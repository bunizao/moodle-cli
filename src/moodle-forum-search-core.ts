import { mapLimit } from "./concurrency.js";
import type { ForumDiscussion, ForumDiscussionRef, ForumSearchHit } from "./models.js";

export interface ForumSearchSource {
  getForums(courseId?: number): Promise<Array<{ id: number; name: string; course_id: number; course_name: string; url: string }>>;
  getForumDiscussionRefs(forumCmid: number): Promise<ForumDiscussionRef[]>;
  getForumDiscussion(discussionId: number, options?: { group?: boolean; forumId?: number }): Promise<ForumDiscussion>;
}

export interface ForumSearchOptions {
  limit?: number;
  courseId?: number;
  forumCmid?: number;
  includePostText?: boolean;
  titlesOnly?: boolean;
  unreadOnly?: boolean;
  sortBy?: "relevance" | "recent";
  maxForums?: number;
  maxDiscussionsPerForum?: number;
  baseUrl?: string;
}

interface PreparedQuery {
  normalized: string;
  tokens: string[];
}

export async function searchForumContent(
  source: ForumSearchSource,
  query: string,
  options: ForumSearchOptions = {},
): Promise<ForumSearchHit[]> {
  const cleanedQuery = query.trim();
  if (!cleanedQuery) {
    return [];
  }
  const prepared = normalizeQuery(cleanedQuery);
  if (!prepared.normalized) {
    return [];
  }

  const includePostText = options.includePostText ?? true;
  const titlesOnly = options.titlesOnly ?? false;
  const unreadOnly = options.unreadOnly ?? false;
  const sortBy = options.sortBy ?? "relevance";
  let forumRefs = await source.getForums(options.courseId);

  if (options.forumCmid !== undefined) {
    forumRefs = forumRefs.filter((ref) => ref.id === options.forumCmid);
    if (!forumRefs.length) {
      forumRefs = [
        {
          id: options.forumCmid,
          name: "",
          course_id: 0,
          course_name: "",
          url: `${(options.baseUrl ?? "").replace(/\/$/, "")}/mod/forum/view.php?id=${options.forumCmid}`,
        },
      ];
    }
  } else if (options.maxForums !== undefined) {
    forumRefs = forumRefs.slice(0, options.maxForums);
  }

  const hits: Array<[number, ForumSearchHit]> = [];
  const seen = new Set<string>();
  const needsPosts = !titlesOnly || unreadOnly || sortBy === "recent";

  // Sliding-window concurrency for listings and discussions; scoring below stays in
  // forum-then-listing order so results remain deterministic.
  const listings = await mapLimit(forumRefs, 6, async (forumRef) => {
    const refs = await source.getForumDiscussionRefs(forumRef.id);
    return options.maxDiscussionsPerForum !== undefined ? refs.slice(0, options.maxDiscussionsPerForum) : refs;
  });
  const discussions = new Map<number, ForumDiscussion>();
  if (needsPosts) {
    const tasks: Array<{ ref: ForumDiscussionRef; forumId: number }> = [];
    for (let i = 0; i < forumRefs.length; i++) {
      const forumId = forumRefs[i].id;
      for (const ref of listings[i]) {
        tasks.push({ ref, forumId });
      }
    }
    const loaded = await mapLimit(tasks, 8, ({ ref, forumId }) =>
      // Forum search already knows the forum module id and group metadata from the listing,
      // so skip the redundant discussion HTML page fetch per thread.
      source.getForumDiscussion(ref.id, { group: false, forumId }),
    );
    for (let i = 0; i < tasks.length; i++) {
      discussions.set(tasks[i].ref.id, loaded[i]);
    }
  }

  for (const [forumIndex, forumRef] of forumRefs.entries()) {
    const refs = listings[forumIndex];

    for (const ref of refs) {
      let discussion: ForumDiscussion | null = null;
      let latestPost: ForumDiscussion["posts"][number] | null = null;
      let discussionHasUnread = false;
      const matchingPostHits: Array<[number, ForumSearchHit]> = [];

      if (needsPosts) {
        discussion = discussions.get(ref.id) ?? await source.getForumDiscussion(ref.id, { group: false, forumId: forumRef.id });
        if (discussion.posts.length) {
          latestPost = discussion.posts.reduce((latest, post) => ((post.time_created || 0) > (latest.time_created || 0) ? post : latest));
          discussionHasUnread = discussion.posts.some((post) => post.unread);
        }
      }

      if (titlesOnly) {
        addSubjectHit({
          hits,
          seen,
          score: matchScorePrepared(ref.subject, prepared),
          prepared,
          ref,
          forumRef,
          discussionHasUnread,
          unreadOnly,
          latestPost,
        });
        continue;
      }

      discussion ??= await source.getForumDiscussion(ref.id, { group: false, forumId: forumRef.id });
      for (const post of discussion.posts) {
        const postSubjectScore = matchScorePrepared(post.subject, prepared);
        const postBodyScore = matchScorePrepared(post.message_text, prepared);
        if (postSubjectScore <= 0 && postBodyScore <= 0) {
          continue;
        }
        if (unreadOnly && !post.unread) {
          continue;
        }

        const matchedIn = postSubjectScore >= postBodyScore ? "post_subject" : "post_body";
        const matchedText = matchedIn === "post_subject" ? post.subject : post.message_text;
        matchingPostHits.push([
          300 + Math.max(postSubjectScore, postBodyScore),
          {
            course_id: forumRef.course_id,
            course_name: forumRef.course_name,
            forum_id: forumRef.id,
            forum_name: forumRef.name,
            group_id: discussion.group_id || ref.group_id,
            group_name: discussion.group_name || ref.group_name,
            discussion_id: ref.id,
            discussion_subject: discussion.subject || ref.subject,
            post_id: post.id,
            author_name: post.author.fullname,
            matched_in: matchedIn,
            snippet: includePostText ? snippetForPrepared(matchedText, prepared) : "",
            unread: post.unread,
            time_created: post.time_created,
            url: post.url || ref.url,
          },
        ]);
      }

      if (matchingPostHits.length) {
        for (const [score, hit] of matchingPostHits) {
          const key = hitKey(hit.discussion_id, hit.post_id);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          hits.push([score, hit]);
        }
        continue;
      }

      addSubjectHit({
        hits,
        seen,
        score: matchScorePrepared(ref.subject, prepared),
        prepared,
        ref,
        forumRef,
        discussionHasUnread,
        unreadOnly,
        latestPost,
      });
    }
  }

  hits.sort(sortBy === "recent" ? sortRecent : sortRelevant);
  return hits.slice(0, options.limit ?? 20).map(([, hit]) => (includePostText ? hit : hit.snippet ? { ...hit, snippet: "" } : hit));
}

function collapseSpaces(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return /[\t\r\n]|\s\s/.test(trimmed) ? trimmed.replace(/\s+/g, " ") : trimmed;
}

export function normalizeQuery(value: string): { normalized: string; tokens: string[] } {
  const normalized = collapseSpaces(value.toLowerCase());
  return { normalized, tokens: normalized ? normalized.split(" ") : [] };
}

function matchScorePrepared(text: string, prepared: PreparedQuery): number {
  if (!text || !prepared.normalized) return 0;
  const haystack = collapseSpaces(text.toLowerCase());
  if (!haystack) return 0;
  if (haystack.includes(prepared.normalized)) {
    return 100 + prepared.normalized.length;
  }
  const { tokens } = prepared;
  if (tokens.length > 1) {
    for (let i = 0; i < tokens.length; i++) {
      if (!haystack.includes(tokens[i])) return 0;
    }
    return 60 + tokens.length;
  }
  return 0;
}

export function matchScore(text: string, query: string): number {
  if (!text) return 0;
  return matchScorePrepared(text, normalizeQuery(query));
}

function snippetForPrepared(text: string, prepared: PreparedQuery, maxLen = 120): string {
  const cleaned = collapseSpaces(text);
  if (!cleaned) {
    return "";
  }

  const { normalized, tokens } = prepared;
  const lower = cleaned.toLowerCase();
  let start = normalized ? lower.indexOf(normalized) : -1;
  if (start < 0) {
    for (const token of tokens) {
      start = lower.indexOf(token);
      if (start >= 0) {
        break;
      }
    }
  }

  if (start < 0 || cleaned.length <= maxLen) {
    return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
  }

  const half = Math.floor(maxLen / 2);
  const left = Math.max(0, start - half);
  const right = Math.min(cleaned.length, left + maxLen);
  let snippet = cleaned.slice(left, right);
  if (left > 0) {
    snippet = `…${snippet}`;
  }
  if (right < cleaned.length) {
    snippet = `${snippet}…`;
  }
  return snippet;
}

export function snippetForText(text: string, query: string, maxLen = 120): string {
  return snippetForPrepared(text, normalizeQuery(query), maxLen);
}

function addSubjectHit(args: {
  hits: Array<[number, ForumSearchHit]>;
  seen: Set<string>;
  score: number;
  prepared: PreparedQuery;
  ref: ForumDiscussionRef;
  forumRef: { id: number; name: string; course_id: number; course_name: string };
  discussionHasUnread: boolean;
  unreadOnly: boolean;
  latestPost: ForumDiscussion["posts"][number] | null;
}): void {
  if (args.score <= 0 || (args.unreadOnly && !args.discussionHasUnread)) {
    return;
  }

  const key = hitKey(args.ref.id, 0);
  if (args.seen.has(key)) {
    return;
  }
  args.seen.add(key);
  args.hits.push([
    400 + args.score,
    {
      course_id: args.forumRef.course_id,
      course_name: args.forumRef.course_name,
      forum_id: args.forumRef.id,
      forum_name: args.forumRef.name,
      group_id: args.ref.group_id,
      group_name: args.ref.group_name,
      discussion_id: args.ref.id,
      discussion_subject: args.ref.subject,
      post_id: 0,
      author_name: "",
      matched_in: "discussion_subject",
      snippet: snippetForPrepared(args.ref.subject, args.prepared),
      unread: args.discussionHasUnread,
      time_created: args.latestPost?.time_created ?? 0,
      url: args.ref.url,
    },
  ]);
}

function sortRecent(a: [number, ForumSearchHit], b: [number, ForumSearchHit]): number {
  return (
    (b[1].time_created || 0) - (a[1].time_created || 0) ||
    b[0] - a[0] ||
    compareText(a[1].course_name, b[1].course_name) ||
    compareText(a[1].forum_name, b[1].forum_name) ||
    a[1].discussion_id - b[1].discussion_id ||
    a[1].post_id - b[1].post_id
  );
}

function sortRelevant(a: [number, ForumSearchHit], b: [number, ForumSearchHit]): number {
  return (
    b[0] - a[0] ||
    compareText(a[1].course_name, b[1].course_name) ||
    compareText(a[1].forum_name, b[1].forum_name) ||
    a[1].discussion_id - b[1].discussion_id ||
    a[1].post_id - b[1].post_id
  );
}

function compareText(a: string, b: string): number {
  return a.toLowerCase().localeCompare(b.toLowerCase());
}

function hitKey(discussionId: number, postId: number): string {
  return `${discussionId}:${postId}`;
}

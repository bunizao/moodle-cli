import { UsageError } from "./errors.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PRIMARY_OBJECT_KEYS = new Set([
  "item",
  "unit",
  "home",
  "attempt",
  "thread",
  "submission",
  "file",
  "conversation",
  "user",
  "completion",
  "message",
  "post",
  "captions",
  "planned",
  "finished",
  "read",
]);

interface PathTree {
  [key: string]: PathTree | true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFieldList(value?: string): string[] | undefined {
  if (value === undefined) return undefined;
  const fields = value.split(",").map((field) => field.trim()).filter(Boolean);
  if (!fields.length) {
    throw new UsageError("--fields must include at least one field.");
  }
  for (const field of fields) {
    const parts = field.split(".");
    if (parts.some((part) => !part || FORBIDDEN_KEYS.has(part))) {
      throw new UsageError(`Invalid field path '${field}'.`);
    }
  }
  return fields;
}

function buildPathTree(fields: readonly string[]): PathTree {
  const root: PathTree = {};
  for (const field of fields) {
    const parts = field.split(".");
    let node: PathTree = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (i === parts.length - 1) {
        node[part] = true;
      } else if (node[part] === true) {
        break;
      } else {
        let child = node[part];
        if (!child) {
          child = {};
          node[part] = child;
        }
        node = child;
      }
    }
  }
  return root;
}

function collectKeys(target: unknown): string[] {
  if (Array.isArray(target)) {
    const seen = new Set<string>();
    for (const item of target) {
      if (isRecord(item)) {
        for (const key of Object.keys(item)) seen.add(key);
      }
    }
    return [...seen];
  }
  return isRecord(target) ? Object.keys(target) : [];
}

function validateTree(target: unknown, tree: PathTree, prefix = ""): string | null {
  if (Array.isArray(target)) {
    if (!target.length) return null;
    const rows = target.filter(isRecord);
    if (!rows.length) {
      const firstKey = Object.keys(tree)[0]!;
      return prefix ? `${prefix}.${firstKey}` : firstKey;
    }
    for (const [key, sub] of Object.entries(tree)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const matchingValues: unknown[] = [];
      for (const row of rows) {
        if (Object.hasOwn(row, key)) matchingValues.push(row[key]);
      }
      if (!matchingValues.length) return path;
      if (sub !== true) {
        const subErr = validateAcrossValues(matchingValues, sub, path);
        if (subErr) return subErr;
      }
    }
    return null;
  }
  if (!isRecord(target)) {
    const firstKey = Object.keys(tree)[0]!;
    return prefix ? `${prefix}.${firstKey}` : firstKey;
  }
  for (const [key, sub] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(target, key)) return path;
    if (sub !== true) {
      const subErr = validateTree(target[key], sub, path);
      if (subErr) return subErr;
    }
  }
  return null;
}

function validateAcrossValues(values: readonly unknown[], tree: PathTree, prefix: string): string | null {
  const flattenedRows: Record<string, unknown>[] = [];
  let sawEmptyArray = false;
  for (const value of values) {
    if (Array.isArray(value)) {
      if (!value.length) sawEmptyArray = true;
      for (const item of value) {
        if (isRecord(item)) flattenedRows.push(item);
      }
    } else if (isRecord(value)) {
      flattenedRows.push(value);
    }
  }
  if (!flattenedRows.length) {
    if (sawEmptyArray) return null;
    const firstKey = Object.keys(tree)[0]!;
    return `${prefix}.${firstKey}`;
  }
  return validateTree(flattenedRows, tree, prefix);
}

function projectTree(target: unknown, tree: PathTree): unknown {
  if (Array.isArray(target)) {
    return target.map((item) => projectTree(item, tree));
  }
  if (!isRecord(target)) return target;
  const picked: Record<string, unknown> = {};
  for (const [key, sub] of Object.entries(tree)) {
    if (!Object.hasOwn(target, key)) continue;
    const value = target[key];
    const projected = sub === true ? value : projectTree(value, sub);
    Object.defineProperty(picked, key, {
      value: projected,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return picked;
}

/**
 * Projects structured CLI output according to `--fields`.
 *
 * Supports:
 * 1. Top-level keys (`units,total`, `item`, `results`)
 * 2. Dotted paths (`due.name,due.due`, `item.name,item.feedback.comments`, `grades.code,grades.items.name`)
 * 3. Auto-descent into the single collection array (`{ due: [...], total }` with `--fields name,due`)
 *    or single wrapped object (`{ item: {...} }` with `--fields id,name,grade`) when requested fields
 *    match the inner rows/object instead of the outer envelope.
 */
export function projectFields(data: unknown, value?: string): unknown {
  const fields = parseFieldList(value);
  if (!fields) return data;

  const tree = buildPathTree(fields);

  if (Array.isArray(data)) {
    if (!data.length) return [];
    const hasObject = data.some(isRecord);
    if (!hasObject) {
      throw new UsageError("--fields can only be used with object or object-array output.");
    }
    const invalid = validateTree(data, tree);
    if (invalid) {
      throw new UsageError(`Unknown field '${invalid}'. Valid fields: ${collectKeys(data).join(", ")}`);
    }
    return projectTree(data, tree);
  }

  if (!isRecord(data)) {
    throw new UsageError("--fields can only be used with object or object-array output.");
  }

  // 1. Direct match on top-level keys or dotted paths from root.
  const rootInvalid = validateTree(data, tree);
  if (rootInvalid === null) {
    return projectTree(data, tree);
  }

  // 2. Identify wrapped object / collection targets for auto-descent.
  const collectionKeys = Object.keys(data).filter((key) => {
    const val = data[key];
    return Array.isArray(val) && (val.length === 0 || val.some(isRecord));
  });
  const objectKeys = Object.keys(data).filter((key) => isRecord(data[key]));
  const primaryObjectKey = objectKeys.length === 1
    && objectKeys[0] !== "scope"
    && (collectionKeys.length === 0 || PRIMARY_OBJECT_KEYS.has(objectKeys[0]!))
    ? objectKeys[0]!
    : undefined;

  // Prefer a primary wrapped object (e.g. `{ item: {...}, threads: [...], total }` or
  // `{ unit: {...}, sections: [...], total }`) over secondary arrays so `--fields id,name`
  // projects `item`/`unit` instead of the secondary collection; callers wanting secondary
  // collection fields can use dotted paths like `threads.id,threads.name`.
  if (primaryObjectKey && validateTree(data[primaryObjectKey], tree) === null) {
    return { ...data, [primaryObjectKey]: projectTree(data[primaryObjectKey], tree) };
  }

  // 3. Auto-descend into a single collection array (e.g. `{ due: [...], total }`,
  //    `{ results: [...], total, forums, units, scope }`).
  if (collectionKeys.length === 1) {
    const collectionKey = collectionKeys[0]!;
    if (validateTree(data[collectionKey], tree) === null) {
      return { ...data, [collectionKey]: projectTree(data[collectionKey], tree) };
    }
  }

  // 4. Empty-list envelopes stripped by stripEmpty (e.g. `{ total: 0 }`) have no rows to project.
  if (
    collectionKeys.length === 0
    && (objectKeys.length === 0 || (objectKeys.length === 1 && objectKeys[0] === "scope"))
    && (data.total === 0 || data.returned === 0)
  ) {
    return data;
  }

  const validParts = [Object.keys(data).join(", ")];
  if (primaryObjectKey) {
    const inner = collectKeys(data[primaryObjectKey]);
    if (inner.length) validParts.push(`${primaryObjectKey} fields: ${inner.join(", ")}`);
  }
  if (collectionKeys.length === 1) {
    const inner = collectKeys(data[collectionKeys[0]!]);
    if (inner.length) validParts.push(`${collectionKeys[0]} fields: ${inner.join(", ")}`);
  }
  throw new UsageError(`Unknown field '${rootInvalid}'. Valid fields: ${validParts.join("; ")}`);
}

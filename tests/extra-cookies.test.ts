import { describe, expect, it, vi } from "vitest";

import {
  captureExtraCookies,
  isCaptchaCookieName,
  mergeExtraCookies,
  parseCaptchaCookies,
  parseExtraCookies,
} from "../src/extra-cookies.js";
import { fetchWithSession } from "../src/session-fetch.js";

describe("extra cookies", () => {
  it("parses configured cookies from a map or a cookie header string", () => {
    expect(parseExtraCookies({ token: "abc", empty: "", count: 2 })).toEqual([{ name: "token", value: "abc" }]);
    expect(parseExtraCookies("a=1; token=x=y; broken; b = 2")).toEqual([
      { name: "a", value: "1" },
      { name: "token", value: "x=y" },
      { name: "b", value: "2" },
    ]);
    expect(parseExtraCookies(undefined)).toEqual([]);
  });

  it("recognizes common bot-protection and captcha cookies", () => {
    for (const name of [
      "aws-waf-token",
      "cf_clearance",
      "__cf_bm",
      "__cfruid",
      "cf_chl_2",
      "_abck",
      "ak_bmsc",
      "bm_sz",
      "bm_sv",
      "_px3",
      "pxhd",
      "_pxvid",
      "datadome",
      "_GRECAPTCHA",
      "hmt_id",
      "incap_ses_123",
      "visid_incap_456",
    ]) {
      expect(isCaptchaCookieName(name)).toBe(true);
    }
    for (const name of ["MoodleSession", "AWSALB", "_ga", "session"]) {
      expect(isCaptchaCookieName(name)).toBe(false);
    }
  });

  it("keeps only challenge cookies from a grab and lets configured values win", () => {
    const captured = captureExtraCookies([
      { name: "MoodleSession", value: "ignore" },
      { name: "aws-waf-token", value: "captured" },
      { name: "cf_clearance", value: "cf" },
    ]);
    const merged = mergeExtraCookies(
      [
        { name: "aws-waf-token", value: "configured" },
        { name: "custom", value: "1" },
      ],
      captured,
    );

    expect(captured).toEqual([
      { name: "aws-waf-token", value: "captured" },
      { name: "cf_clearance", value: "cf" },
    ]);
    expect(merged).toEqual([
      { name: "aws-waf-token", value: "configured" },
      { name: "custom", value: "1" },
      { name: "cf_clearance", value: "cf" },
    ]);
  });

  it("extracts challenge cookies from a pasted cookie header or cURL command", () => {
    const pasted = `curl 'https://school.example.edu/my/?id=5' -H 'cookie: MoodleSession=abc; aws-waf-token=waf-token; cf_clearance=cf-token; _ga=1'`;
    expect(parseCaptchaCookies(pasted)).toEqual([
      { name: "aws-waf-token", value: "waf-token" },
      { name: "cf_clearance", value: "cf-token" },
    ]);
    expect(parseCaptchaCookies("MoodleSession=abc; _ga=1")).toEqual([]);
  });

  it("sends extra cookies alongside the session cookie on same-site requests", async () => {
    const extraCookies = mergeExtraCookies(
      [{ name: "cf_clearance", value: "cf" }],
      captureExtraCookies([{ name: "aws-waf-token", value: "waf" }]),
    );
    let sent = "";
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      sent = new Headers(init?.headers).get("cookie") ?? "";
      return new Response("ok");
    });

    await fetchWithSession(
      "https://school.example.edu/my",
      {},
      "https://school.example.edu",
      { name: "MoodleSession", value: "session" },
      fetcher as unknown as typeof fetch,
      extraCookies,
    );

    expect(sent.split("; ").sort()).toEqual(["MoodleSession=session", "aws-waf-token=waf", "cf_clearance=cf"].sort());
  });
});

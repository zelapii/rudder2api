import { describe, expect, test } from "bun:test";
import {
  cookieHeaderFromJar,
  mergeSetCookies,
  normalizeJar,
  parseCookieHeader,
  parseSetCookie,
} from "../src/cookies.js";

describe("cookies", () => {
  test("parses a cookie header", () => {
    const jar = parseCookieHeader("a=1; b=two=2; c=;");
    expect(jar).toEqual({ a: { value: "1" }, b: { value: "two=2" }, c: { value: "" } });
    expect(cookieHeaderFromJar(jar)).toBe("a=1; b=two=2; c=");
  });

  test("parses set-cookie attributes", () => {
    const cookie = parseSetCookie("sid=abc; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax");
    expect(cookie.name).toBe("sid");
    expect(cookie.value).toBe("abc");
    expect(cookie.expiresAt).toBeGreaterThan(Date.now());
    expect(cookie.expired).toBe(false);
  });

  test("deleting a cookie via Max-Age=0 removes it", () => {
    const jar = parseCookieHeader("sid=abc; keep=1");
    const { changed } = mergeSetCookies(jar, ["sid=; Max-Age=0; Path=/"]);
    expect(changed).toBe(true);
    expect(jar.sid).toBeUndefined();
    expect(jar.keep.value).toBe("1");
  });

  test("merges updated cookie values", () => {
    const jar = parseCookieHeader("sid=old");
    mergeSetCookies(jar, ["sid=new; Max-Age=60"]);
    expect(jar.sid.value).toBe("new");
  });

  test("normalizes string and object inputs", () => {
    expect(normalizeJar("x=1; y=2")).toEqual({ x: { value: "1" }, y: { value: "2" } });
    expect(normalizeJar({ x: "1", y: { value: "2", expiresAt: 123 } })).toEqual({
      x: { value: "1" },
      y: { value: "2", expiresAt: 123 },
    });
  });
});

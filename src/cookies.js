/**
 * Minimal cookie jar helpers.
 *
 * A jar is a plain object: { [name]: { value: string, expiresAt?: number } }.
 * We only key by name (not domain/path) because the gateway talks to exactly
 * one upstream origin per account.
 */

/**
 * @param {string} header
 * @returns {Record<string, { value: string }>}
 */
export function parseCookieHeader(header) {
  /** @type {Record<string, { value: string }>} */
  const jar = {};
  for (const part of String(header || "").split(";")) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const name = item.slice(0, eq).trim();
    const value = item.slice(eq + 1).trim();
    if (name) jar[name] = { value };
  }
  return jar;
}

/**
 * Parse one Set-Cookie header into a cookie record.
 * @param {string} header
 */
export function parseSetCookie(header) {
  const [pair, ...attrs] = String(header || "").split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  /** @type {{ name: string, value: string, expiresAt?: number, expired: boolean }} */
  const cookie = { name, value, expired: false };
  for (const attr of attrs) {
    const [rawKey, ...rest] = attr.split("=");
    const k = rawKey.trim().toLowerCase();
    const v = rest.join("=").trim();
    if (k === "max-age") {
      const seconds = Number.parseInt(v, 10);
      if (Number.isFinite(seconds)) {
        if (seconds <= 0) cookie.expired = true;
        else cookie.expiresAt = Date.now() + seconds * 1000;
      }
    } else if (k === "expires") {
      const ts = Date.parse(v);
      if (Number.isFinite(ts)) {
        if (ts <= Date.now()) cookie.expired = true;
        else cookie.expiresAt = ts;
      }
    }
  }
  return cookie;
}

/**
 * Merge Set-Cookie headers into a jar (mutates and returns it).
 * @param {Record<string, { value: string, expiresAt?: number }>} jar
 * @param {string[]} setCookies
 */
export function mergeSetCookies(jar, setCookies) {
  let changed = false;
  for (const header of setCookies || []) {
    const cookie = parseSetCookie(header);
    if (!cookie) continue;
    if (cookie.expired || isExpired(cookie)) {
      if (cookie.name in jar) {
        delete jar[cookie.name];
        changed = true;
      }
      continue;
    }
    const next = { value: cookie.value };
    if (cookie.expiresAt) next.expiresAt = cookie.expiresAt;
    const prev = jar[cookie.name];
    if (!prev || prev.value !== next.value || prev.expiresAt !== next.expiresAt) {
      jar[cookie.name] = next;
      changed = true;
    }
  }
  return { jar, changed };
}

/** @param {{ expiresAt?: number }} cookie */
export function isExpired(cookie) {
  return Boolean(cookie?.expiresAt && cookie.expiresAt <= Date.now());
}

/**
 * @param {Record<string, { value: string, expiresAt?: number }>} jar
 */
export function cookieHeaderFromJar(jar) {
  return Object.entries(jar || {})
    .filter(([, c]) => !isExpired(c))
    .map(([name, c]) => `${name}=${c.value}`)
    .join("; ");
}

/**
 * Drop expired cookies from a jar in place.
 * @param {Record<string, { value: string, expiresAt?: number }>} jar
 */
export function pruneJar(jar) {
  let changed = false;
  for (const [name, cookie] of Object.entries(jar || {})) {
    if (isExpired(cookie)) {
      delete jar[name];
      changed = true;
    }
  }
  return changed;
}

/**
 * Normalize whatever the caller sent (raw header string, jar object) into a jar.
 * @param {string | Record<string, string | { value: string, expiresAt?: number }>} input
 */
export function normalizeJar(input) {
  if (!input) return {};
  if (typeof input === "string") return parseCookieHeader(input);
  /** @type {Record<string, { value: string }>} */
  const jar = {};
  for (const [name, v] of Object.entries(input)) {
    if (v && typeof v === "object" && "value" in v) {
      jar[name] = { value: String(v.value), ...(v.expiresAt ? { expiresAt: v.expiresAt } : {}) };
    } else if (v !== undefined && v !== null) {
      jar[name] = { value: String(v) };
    }
  }
  return jar;
}

/**
 * Extract Set-Cookie headers from a Headers object.
 * @param {Headers} headers
 */
export function setCookiesOf(headers) {
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (list?.length) return list;
  }
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

export function maskJar(jar) {
  return Object.fromEntries(
    Object.entries(jar || {}).map(([name, c]) => [
      name,
      c.value.length > 8 ? `${c.value.slice(0, 4)}…${c.value.slice(-4)}` : "…",
    ]),
  );
}

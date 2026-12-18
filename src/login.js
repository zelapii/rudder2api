import { cookieHeaderFromJar, mergeSetCookies, setCookiesOf } from "./cookies.js";

export class LoginError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = "LoginError";
    this.code = info.code || "login_failed";
    this.status = info.status || 401;
  }
}

function decodeEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

/**
 * Find the email/password form on the login page and read its fields.
 * @param {string} html
 */
export function parseLoginForm(html) {
  const forms = String(html).match(/<form\b[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /\bname="password"/i.test(f));
  if (!form) throw new LoginError("login form not found on the page");
  const fields = [];
  for (const tag of form.match(/<input\b[^>]*>/gi) || []) {
    const name = tag.match(/\bname="([^"]*)"/i);
    if (!name) continue;
    const value = tag.match(/\bvalue="([^"]*)"/i);
    fields.push([decodeEntities(name[1]), value ? decodeEntities(value[1]) : ""]);
  }
  const action = form.match(/\baction="([^"]*)"/i)?.[1] || "";
  return { fields, action: decodeEntities(action) };
}

/**
 * @param {[string, string][]} fields
 */
export function multipartBody(fields) {
  const boundary = `----rudder2api${crypto.randomUUID().replace(/-/g, "")}`;
  let body = "";
  for (const [name, value] of fields) {
    body += `--${boundary}\r\n`;
    body += `Content-Disposition: form-data; name="${name.replace(/"/g, "%22")}"\r\n\r\n`;
    body += `${value}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { body: new TextEncoder().encode(body), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** @param {string} html */
function visibleAlert(html) {
  const match = /role="alert"[^>]*>([\s\S]*?)<\//i.exec(html);
  if (!match) return null;
  const text = decodeEntities(match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return text || null;
}

function isCloudflareCookie(name) {
  return /^(_|__)?cf/i.test(name) || name === "cf_clearance" || name.startsWith("__cf");
}

/**
 * Sign in to rudder.chat with email + password and return the resulting cookie jar.
 * The password is used once and never stored.
 * @param {ReturnType<import("./config.js").loadConfig>} cfg
 * @param {{ email: string, password: string, next?: string, fetchImpl?: typeof fetch }} input
 */
export async function loginToRudder(cfg, input) {
  const fetchImpl = input.fetchImpl || fetch;
  const email = String(input.email || "").trim();
  const password = String(input.password || "");
  if (!email || !password) throw new LoginError("email and password are required", { status: 400 });
  const next = input.next || "/chat";
  const ua = cfg.userAgent;
  /** @type {Record<string, { value: string, expiresAt?: number }>} */
  const jar = {};

  const pageRes = await fetchImpl(`${cfg.upstream}/login`, {
    headers: { "user-agent": ua, accept: "text/html" },
  });
  if (!pageRes.ok) throw new LoginError(`login page returned HTTP ${pageRes.status}`, { status: 502 });
  mergeSetCookies(jar, setCookiesOf(pageRes.headers));
  const html = await pageRes.text();
  const { fields, action } = parseLoginForm(html);

  if (fields.some(([name]) => name === "cf-turnstile-response")) {
    throw new LoginError(
      "rudder.chat is asking for a captcha; sign in with the browser extension instead",
      { code: "captcha_required" },
    );
  }

  const replacements = {
    email,
    password,
    device_fingerprint: `rudder2api-${crypto.randomUUID()}`,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    next,
  };
  const seen = new Set();
  const outgoing = fields.map(([name, value]) => {
    seen.add(name);
    return [name, name in replacements ? replacements[name] : value];
  });
  for (const [name, value] of Object.entries(replacements)) {
    if (!seen.has(name)) outgoing.push([name, value]);
  }

  const { body, contentType } = multipartBody(outgoing);
  const postUrl = action ? new URL(action, cfg.upstream).toString() : `${cfg.upstream}/login`;
  const res = await fetchImpl(postUrl, {
    method: "POST",
    headers: {
      "content-type": contentType,
      origin: cfg.upstream,
      referer: `${cfg.upstream}/login`,
      "user-agent": ua,
      cookie: cookieHeaderFromJar(jar),
      accept: "text/html,application/xhtml+xml",
    },
    body,
    redirect: "manual",
  });
  mergeSetCookies(jar, setCookiesOf(res.headers));
  const text = await res.text();

  const alert = visibleAlert(text);
  if (alert) throw new LoginError(alert);

  let location = res.headers.get("location") || res.headers.get("x-nextjs-redirect") || "";
  if (!location) {
    const match = text.match(/window\.location\.(?:assign|replace)\(["']([^"']+)["']\)/);
    if (match) location = match[1];
  }
  if (location && /\/login(?:[/?#]|$)/.test(location)) {
    throw new LoginError(`login was rejected (redirected to ${location})`);
  }

  if (location) {
    let current = new URL(location, cfg.upstream);
    for (let hop = 0; hop < 3; hop++) {
      const follow = await fetchImpl(current, {
        headers: {
          "user-agent": ua,
          cookie: cookieHeaderFromJar(jar),
          accept: "text/html",
        },
        redirect: "manual",
      });
      mergeSetCookies(jar, setCookiesOf(follow.headers));
      const nextLocation = follow.headers.get("location");
      if (!nextLocation || follow.status < 300 || follow.status >= 400) break;
      current = new URL(nextLocation, current);
      if (/\/login(?:[/?#]|$)/.test(current.pathname)) {
        throw new LoginError(`login was rejected (redirected to ${current.pathname})`);
      }
    }
  }

  const authCookies = Object.keys(jar).filter((name) => !isCloudflareCookie(name));
  if (!authCookies.length) {
    throw new LoginError(
      "login finished but no session cookies were set (PIN/2FA may be required; use the browser extension)",
      { code: "no_cookies" },
    );
  }
  return { cookies: jar, next };
}

/**
 * Send a one-time PIN email. Requires the login page action fields, so keep it
 * behind the same form flow. Not wired to the admin yet.
 * @param {ReturnType<import("./config.js").loadConfig>} cfg
 */
export async function requestLoginPin(cfg) {
  throw new LoginError("one-time PIN login is not supported yet; use password or the extension", {
    code: "pin_unsupported",
    status: 501,
  });
}

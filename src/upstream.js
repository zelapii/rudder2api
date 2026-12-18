import { cookieHeaderFromJar, setCookiesOf } from "./cookies.js";

export class UpstreamError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, body?: any, retryAfter?: number }} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = info.status || 0;
    this.code = info.code || "";
    this.body = info.body;
    this.retryAfter = info.retryAfter;
  }
}

export class AuthError extends UpstreamError {
  constructor(message = "upstream rejected the session cookies", info = {}) {
    super(message, { ...info, code: info.code || "unauthorized" });
    this.name = "AuthError";
  }
}

export class RateLimitError extends UpstreamError {
  constructor(message = "upstream rate limit", info = {}) {
    super(message, { ...info, code: info.code || "rate_limited" });
    this.name = "RateLimitError";
  }
}

function errorFromResponse(status, text, headers) {
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text ? { raw: text.slice(0, 1000) } : null;
  }
  const message =
    body?.error?.message ||
    body?.message ||
    (typeof body?.error === "string" ? body.error : "") ||
    body?.detail ||
    `upstream HTTP ${status}`;
  const retryAfter = Number(headers.get("retry-after")) || undefined;
  if (status === 401 || status === 403) {
    return new AuthError(String(message), { status, body });
  }
  if (status === 429) {
    return new RateLimitError(String(message), { status, body, retryAfter });
  }
  return new UpstreamError(String(message), { status, body, retryAfter });
}

/** @param {AbortSignal | undefined} signal @param {number} ms */
export function timeoutSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return { signal: timeout, cancel() {} };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([signal, timeout]), cancel() {} };
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  timeout.addEventListener("abort", () => controller.abort(timeout.reason), { once: true });
  return {
    signal: controller.signal,
    cancel() {
      signal.removeEventListener("abort", abort);
    },
  };
}

/**
 * Parse a text/event-stream body into { event, data } records.
 * @param {ReadableStream<Uint8Array>} body
 */
export async function* readSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");
      for (;;) {
        const idx = buffer.indexOf("\n\n");
        if (idx < 0) break;
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let event = "message";
        const dataLines = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        const raw = dataLines.join("\n");
        let data = raw;
        try {
          data = JSON.parse(raw);
        } catch {
          // keep raw string
        }
        yield { event, data };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export class RudderUpstream {
  /**
   * @param {import("./accounts.js").Account} account
   * @param {ReturnType<import("./config.js").loadConfig>} cfg
   * @param {{ onCookies?: (setCookies: string[]) => void }} [hooks]
   */
  constructor(account, cfg, hooks = {}) {
    this.account = account;
    this.cfg = cfg;
    this.hooks = hooks;
    this._attestCache = null;
    this._userId = null;
  }

  /** @param {boolean} json */
  headers(json = false) {
    /** @type {Record<string, string>} */
    const headers = {
      accept: json ? "application/json" : "text/event-stream, application/json",
      "accept-language": "en-US,en;q=0.9",
      cookie: cookieHeaderFromJar(this.account.cookies),
      origin: this.cfg.upstream,
      referer: `${this.cfg.upstream}/chat`,
      "user-agent": this.account.userAgent || this.cfg.userAgent,
    };
    if (json) headers["content-type"] = "application/json";
    return headers;
  }

  /**
   * @param {string} path
   * @param {{ method?: string, body?: any, signal?: AbortSignal, timeoutMs?: number, json?: boolean }} [opts]
   */
  async request(path, opts = {}) {
    const url = path.startsWith("http") ? path : `${this.cfg.upstream}${path}`;
    const { signal, cancel } = timeoutSignal(
      opts.signal,
      opts.timeoutMs ?? this.cfg.timeoutMs,
    );
    /** @type {RequestInit} */
    const init = {
      method: opts.method || "GET",
      headers: this.headers(opts.body !== undefined),
      redirect: "manual",
      signal,
    };
    if (this.account.proxy) init.proxy = this.account.proxy;
    if (opts.body !== undefined) {
      init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    try {
      const response = await fetch(url, init);
      const setCookies = setCookiesOf(response.headers);
      if (setCookies.length) this.hooks.onCookies?.(setCookies);
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw errorFromResponse(response.status, text, response.headers);
      }
      return response;
    } finally {
      cancel();
    }
  }

  async me() {
    const response = await this.request("/api/me/profile", { json: true });
    return response.json();
  }

  async attest() {
    if (this._attestCache && Date.now() - this._attestCache.at < 30 * 60_000) {
      return this._attestCache.value;
    }
    let challenge;
    try {
      const response = await this.request("/api/chat/attest", { json: true });
      challenge = await response.json();
    } catch {
      return null;
    }
    if (!challenge || "off" in challenge) {
      this._attestCache = { at: Date.now(), value: null };
      return null;
    }
    if (!challenge.key || challenge.epoch === undefined) return null;

    let userId = this._userId;
    if (!userId) {
      const profile = await this.me().catch(() => null);
      userId =
        profile?.user?.id ||
        profile?.userId ||
        profile?.user_id ||
        profile?.id ||
        profile?.user?.userId ||
        null;
      this._userId = userId;
    }
    if (!userId) return null;

    const epoch = String(challenge.epoch);
    const scheme = Number(challenge.scheme) || 0;
    const message = attestMessage(scheme, String(userId), epoch);
    const hex = await hmacHex(String(challenge.key), message);
    const value = JSON.stringify({ s: hex, e: challenge.epoch, h: hex });
    this._attestCache = { at: Date.now(), value };
    return value;
  }

  /**
   * @param {{ model?: string, temporary?: boolean, folderId?: string, signal?: AbortSignal }} [opts]
   */
  async createSession(opts = {}) {
    /** @type {Record<string, any>} */
    const body = { model: opts.model || this.cfg.defaultModel };
    if (opts.temporary) body.temporary = true;
    if (opts.folderId) body.folder_id = opts.folderId;
    const response = await this.request("/api/direct-chat/sessions", {
      method: "POST",
      body,
      signal: opts.signal,
      json: true,
    });
    const data = await response.json();
    const id = data?.session?.id || data?.session_id || data?.id;
    if (!id) throw new UpstreamError("upstream did not return a session id", { body: data });
    return String(id);
  }

  /**
   * Upload one attachment through the same flow as the web composer:
   * POST /api/direct-chat/upload -> PUT to storage.
   * @param {{ bytes: Uint8Array, mime: string, name: string, kind: string }} input
   */
  async uploadAttachment(input) {
    const response = await this.request("/api/direct-chat/upload", {
      method: "POST",
      body: {
        kind: input.kind,
        name: input.name,
        mime: input.mime,
        bytes: input.bytes.length,
      },
      json: true,
    });
    const data = await response.json().catch(() => ({}));
    const mime = input.mime || "application/octet-stream";

    if (data.ok && data.path && data.store === "r2" && data.upload_url) {
      const put = await fetch(data.upload_url, {
        method: "PUT",
        body: input.bytes,
        headers: { "content-type": mime },
      });
      if (!put.ok) {
        throw new UpstreamError(`attachment upload failed: HTTP ${put.status}`, {
          status: put.status,
        });
      }
      return {
        kind: input.kind,
        mime,
        name: input.name,
        bytes: input.bytes.length,
        storage_path: data.path,
        store: data.store,
      };
    }

    if (!data.ok || !data.path || !data.token) {
      throw new UpstreamError(String(data.detail || "couldn't prepare attachment upload"), {
        status: 502,
        body: data,
      });
    }

    const url = new URL(
      `${this.cfg.storageOrigin}/storage/v1/object/upload/sign/chat-uploads/${data.path}`,
    );
    url.searchParams.set("token", data.token);
    const put = await fetch(url, {
      method: "PUT",
      body: input.bytes,
      headers: {
        "content-type": mime,
        "cache-control": "max-age=3600",
        "x-upsert": "false",
      },
    });
    if (!put.ok) {
      const text = await put.text().catch(() => "");
      throw new UpstreamError(
        `attachment upload failed: HTTP ${put.status} ${text.slice(0, 160)}`,
        { status: put.status },
      );
    }
    return {
      kind: input.kind,
      mime,
      name: input.name,
      bytes: input.bytes.length,
      storage_path: data.path,
    };
  }

  /**
   * Resolve a stored media object to a short-lived signed URL.
   * @param {{ storagePath: string, name?: string, store?: string }} input
   */
  async fileLink(input) {
    const response = await this.request("/api/direct-chat/file-link", {
      method: "POST",
      body: {
        path: input.storagePath,
        name: input.name || input.storagePath.split("/").pop() || "file",
        store: input.store ?? null,
      },
      json: true,
    });
    const data = await response.json().catch(() => null);
    return data?.url || null;
  }

  /** @param {AbortSignal} [signal] */
  async listSessions(signal) {
    const response = await this.request("/api/direct-chat/sessions", { signal, json: true });
    return response.json();
  }

  /** @param {string} id */
  async deleteSession(id, signal) {
    await this.request(`/api/direct-chat/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      signal,
      timeoutMs: 15_000,
    });
  }

  /**
   * Send one message and yield raw upstream SSE events.
   * @param {{
   *   sessionId: string,
   *   content: string,
   *   model?: string,
   *   webSearch?: string,
   *   attachments?: any[],
   *   signal?: AbortSignal,
   * }} opts
   */
  async *send(opts) {
    const attest = await this.attest().catch(() => null);
    /** @type {Record<string, any>} */
    const body = {
      sessionId: opts.sessionId,
      content: opts.content,
      model: opts.model || this.cfg.defaultModel,
      roomMessageId: crypto.randomUUID(),
      webSearch: opts.webSearch || "auto",
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    };
    if (opts.attachments?.length) body.attachments = opts.attachments;

    /** @type {RequestInit} */
    const init = {
      method: "POST",
      headers: {
        ...this.headers(true),
        ...(attest ? { "x-th-ca": attest } : {}),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
      redirect: "manual",
    };
    if (this.account.proxy) init.proxy = this.account.proxy;

    const response = await fetch(`${this.cfg.upstream}/api/direct-chat/stream`, init);
    const setCookies = setCookiesOf(response.headers);
    if (setCookies.length) this.hooks.onCookies?.(setCookies);

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      throw errorFromResponse(response.status, text, response.headers);
    }
    yield* readSSE(response.body);
  }
}

/**
 * Same message derivation as the web client.
 * @param {number} scheme
 * @param {string} userId
 * @param {string} epoch
 */
export function attestMessage(scheme, userId, epoch) {
  switch (((scheme % 6) + 6) % 6) {
    case 0:
      return `${userId}:${epoch}`;
    case 1:
      return `${epoch}|${userId}|th`;
    case 2:
      return `th.${userId}.${epoch}.c`;
    case 3:
      return `${epoch}~${userId.slice(0, 8)}~${userId}`;
    case 4:
      return `rc/${userId}/${epoch}/rc`;
    default:
      return `${userId.split("-").join("")}#${epoch}`;
  }
}

/**
 * @param {string} key
 * @param {string} message
 */
export async function hmacHex(key, message) {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message)),
  );
  return Array.from(signature, (b) => b.toString(16).padStart(2, "0")).join("");
}

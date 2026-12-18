import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class AttachmentError extends Error {
  constructor(message) {
    super(message);
    this.name = "AttachmentError";
    this.status = 400;
    this.type = "invalid_request_error";
  }
}

export const MAX_ATTACHMENTS = 4;
export const KIND_LIMITS = {
  image: 10 * 1024 * 1024,
  audio: 10 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  file: 4 * 1024 * 1024,
};

/** @param {string} mime */
export function kindForMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("video/")) return "video";
  return "file";
}

const EXT_BY_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/webm": ".webm",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/markdown": ".md",
};

/** @param {string} mime @param {string} [name] */
export function extensionFor(mime, name) {
  const fromName = name?.match(/\.[a-z0-9]{1,8}$/i)?.[0];
  if (fromName) return fromName.toLowerCase();
  return EXT_BY_MIME[String(mime || "").toLowerCase()] || ".bin";
}

/** @param {string} url */
export function parseDataUrl(url) {
  const match = /^data:([^,]*?),(.*)$/s.exec(String(url || ""));
  if (!match) return null;
  const meta = match[1];
  const payload = match[2];
  const isBase64 = /;base64$/i.test(meta);
  const mime = meta.replace(/;base64$/i, "").split(";")[0] || "application/octet-stream";
  let bytes;
  if (isBase64) {
    try {
      bytes = Buffer.from(payload, "base64");
    } catch {
      throw new AttachmentError("invalid base64 in data URL");
    }
  } else {
    bytes = Buffer.from(decodeURIComponent(payload), "utf8");
  }
  if (!bytes.length) throw new AttachmentError("attachment is empty");
  return { mime, bytes: new Uint8Array(bytes) };
}

/** @param {string} ip */
export function isPrivateIp(ip) {
  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (family === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    if (/^f[cd]/.test(s)) return true;
    if (/^fe[89ab]/.test(s)) return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  return true;
}

/** @param {string} hostname */
async function assertPublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new AttachmentError("attachment URL points to a private host");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new AttachmentError("attachment URL points to a private address");
    return;
  }
  let records;
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new AttachmentError(`cannot resolve attachment host ${host}`);
  }
  if (!records.length) throw new AttachmentError(`cannot resolve attachment host ${host}`);
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new AttachmentError("attachment URL resolves to a private address");
    }
  }
}

/**
 * @param {ReadableStream<Uint8Array> | null} body
 * @param {number} maxBytes
 */
async function readLimited(body, maxBytes) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        throw new AttachmentError(`attachment is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * SSRF-guarded download: http(s) only, public addresses only, redirects re-checked.
 * @param {string} url
 * @param {number} maxBytes
 * @param {typeof fetch} fetchImpl
 */
export async function fetchUrlBytes(url, maxBytes, fetchImpl = fetch) {
  let current;
  try {
    current = new URL(url);
  } catch {
    throw new AttachmentError("invalid attachment URL");
  }
  for (let hop = 0; hop <= 3; hop++) {
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      throw new AttachmentError("attachment URL must be http or https");
    }
    await assertPublicHost(current.hostname);
    const res = await fetchImpl(current, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new AttachmentError("attachment redirect without location");
      current = new URL(location, current);
      continue;
    }
    if (!res.ok) throw new AttachmentError(`failed to download attachment: HTTP ${res.status}`);
    const length = Number(res.headers.get("content-length") || 0);
    if (length && length > maxBytes) {
      throw new AttachmentError(`attachment is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`);
    }
    const bytes = await readLimited(res.body, maxBytes);
    if (!bytes.length) throw new AttachmentError("attachment is empty");
    const mime = (res.headers.get("content-type") || "").split(";")[0].trim() ||
      "application/octet-stream";
    return { bytes, mime };
  }
  throw new AttachmentError("too many redirects while downloading attachment");
}

/**
 * Turn one source description (from the OpenAI request) into raw bytes.
 * @param {any} source
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export async function loadSource(source, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  let mime = source.mime || "";
  let bytes = null;
  let name = source.name || "";

  if (source.data) {
    const data = String(source.data);
    const parsed = data.startsWith("data:") ? parseDataUrl(data) : null;
    if (parsed) {
      mime = mime || parsed.mime;
      bytes = parsed.bytes;
    } else {
      const buffer = Buffer.from(data, "base64");
      if (!buffer.length) throw new AttachmentError("attachment is empty");
      bytes = new Uint8Array(buffer);
    }
  } else if (source.url) {
    if (String(source.url).startsWith("data:")) {
      const parsed = parseDataUrl(source.url);
      mime = mime || parsed.mime;
      bytes = parsed.bytes;
    } else {
      const kind = kindForMime(mime || "application/octet-stream");
      const maxBytes = KIND_LIMITS[kind] ?? KIND_LIMITS.file;
      const fetched = await fetchUrlBytes(source.url, maxBytes, fetchImpl);
      mime = mime || fetched.mime;
      bytes = fetched.bytes;
      if (!name) {
        try {
          name = decodeURIComponent(new URL(source.url).pathname.split("/").pop() || "");
        } catch {
          name = "";
        }
      }
    }
  } else {
    throw new AttachmentError("attachment source has no url or data");
  }

  mime = mime || "application/octet-stream";
  const kind = kindForMime(mime);
  const limit = KIND_LIMITS[kind] ?? KIND_LIMITS.file;
  if (bytes.length > limit) {
    throw new AttachmentError(
      `${kind} attachment is larger than ${Math.floor(limit / 1024 / 1024)} MB`,
    );
  }
  if (!name) name = `${kind}${extensionFor(mime)}`;
  return { kind, mime, name, bytes };
}

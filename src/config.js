import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const DEFAULT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function int(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

const DEFAULT_MODEL_DESCRIPTIONS = {
  "th-rudder:free": "Rudder free-tier model: text, vision, image generation and web search",
  "th-rudder:pro": "Rudder pro-tier model",
  rudder: "Alias for the default Rudder model",
  auto: "Automatic routing to the best available model",
};

/**
 * `model=inputPer1M/outputPer1M/perImage;model2=...`
 * @param {string | undefined} value
 */
function parsePricing(value) {
  const out = {};
  for (const item of String(value || "").split(";")) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const id = item.slice(0, eq).trim();
    const [input, output, image] = item
      .slice(eq + 1)
      .split("/")
      .map((n) => Number(n) || 0);
    out[id] = { input, output, image };
  }
  return out;
}

function parseDescriptions(value) {
  const out = {};
  for (const item of String(value || "").split(";")) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Build a config object. Tests pass overrides instead of touching process.env.
 * @param {Record<string, string | undefined>} [env]
 */
export function loadConfig(env = process.env) {
  const dataDir = resolve(env.RUDDER2API_DATA_DIR || "./data");
  mkdirSync(dataDir, { recursive: true });

  let key = (env.RUDDER2API_KEY || "").trim();
  if (!key) {
    const keyFile = join(dataDir, "api-key.txt");
    try {
      key = readFileSync(keyFile, "utf8").trim();
    } catch {
      key = "";
    }
    if (!key) {
      key = `r2a_${crypto.randomUUID().replace(/-/g, "")}`;
      writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
    }
  }

  const models = (env.RUDDER2API_MODELS ||
    "th-rudder:free,th-rudder:pro,rudder,auto")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    host: env.RUDDER2API_HOST || "127.0.0.1",
    port: int(env.RUDDER2API_PORT, 18620),
    key,
    upstream: (env.RUDDER2API_UPSTREAM || "https://rudder.chat").replace(/\/+$/, ""),
    storageOrigin: (
      env.RUDDER2API_STORAGE_ORIGIN || "https://auth.tokenharbor.ai"
    ).replace(/\/+$/, ""),
    publicUrl: (env.RUDDER2API_PUBLIC_URL || "").replace(/\/+$/, ""),
    maxBodyBytes: int(env.RUDDER2API_MAX_BODY_MB, 256) * 1024 * 1024,
    defaultModel: env.RUDDER2API_MODEL || "th-rudder:free",
    models,
    modelDescriptions: {
      ...DEFAULT_MODEL_DESCRIPTIONS,
      ...parseDescriptions(env.RUDDER2API_MODEL_DESCRIPTIONS),
    },
    pricing: parsePricing(env.RUDDER2API_PRICING),
    updateCheck: bool(env.RUDDER2API_UPDATE_CHECK, true),
    updateRepo: env.RUDDER2API_UPDATE_REPO || "zelapii/rudder2api",
    updateTimeoutMs: int(env.RUDDER2API_UPDATE_TIMEOUT_MS, 8000),
    dataDir,
    keepSessions: bool(env.RUDDER2API_KEEP_SESSIONS, false),
    timeoutMs: int(env.RUDDER2API_TIMEOUT_MS, 600_000),
    userAgent: env.RUDDER2API_USER_AGENT || DEFAULT_UA,
    version: "0.1.0",
  };
}

export const CFG = loadConfig();

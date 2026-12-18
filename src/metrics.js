import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function emptyBucket() {
  return {
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    images: 0,
    cost: 0,
    errors: 0,
  };
}

function addTo(bucket, entry) {
  bucket.requests += 1;
  bucket.prompt_tokens += entry.prompt_tokens || 0;
  bucket.completion_tokens += entry.completion_tokens || 0;
  bucket.images += entry.images || 0;
  bucket.cost += entry.cost || 0;
  if (entry.status !== "ok") bucket.errors += 1;
}

function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Request log + usage aggregation, persisted as JSONL in data/logs.jsonl.
 * Aggregates cover the retained window (the most recent maxLogs entries).
 */
export class Metrics {
  /**
   * @param {string} dataDir
   * @param {{ pricing?: Record<string, { input: number, output: number, image: number }>, maxLogs?: number }} [options]
   */
  constructor(dataDir, options = {}) {
    this.file = join(dataDir, "logs.jsonl");
    this.pricing = options.pricing || {};
    this.maxLogs = options.maxLogs || 5000;
    /** @type {any[]} */
    this.logs = [];
    this.totals = emptyBucket();
    /** @type {Record<string, any>} */
    this.byModel = {};
    /** @type {Record<string, any>} */
    this.byAccount = {};
    /** @type {Record<string, any>} */
    this.byDay = {};
    this.load();
  }

  load() {
    this.logs = [];
    this.totals = emptyBucket();
    this.byModel = {};
    this.byAccount = {};
    this.byDay = {};
    if (!existsSync(this.file)) return;
    let lines = [];
    try {
      lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
    } catch {
      return;
    }
    const kept = lines.slice(-this.maxLogs);
    for (const line of kept) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      this.logs.push(entry);
      this.aggregate(entry);
    }
    if (lines.length > this.maxLogs * 2) {
      this.rewriteFile();
    }
  }

  rewriteFile() {
    const body = this.logs.map((entry) => JSON.stringify(entry)).join("\n");
    writeFileSync(this.file, body ? `${body}\n` : "", { mode: 0o600 });
  }

  aggregate(entry) {
    addTo(this.totals, entry);
    const model = entry.model || "unknown";
    this.byModel[model] ||= emptyBucket();
    addTo(this.byModel[model], entry);
    const account = entry.account || "unknown";
    this.byAccount[account] ||= emptyBucket();
    addTo(this.byAccount[account], entry);
    const day = dayKey(entry.ts);
    this.byDay[day] ||= emptyBucket();
    addTo(this.byDay[day], entry);
  }

  costFor(model, { prompt = 0, completion = 0, images = 0 } = {}) {
    const price = this.pricing[model] || this.pricing["*"] || { input: 0, output: 0, image: 0 };
    return (
      (prompt / 1_000_000) * (price.input || 0) +
      (completion / 1_000_000) * (price.output || 0) +
      images * (price.image || 0)
    );
  }

  /**
   * @param {{ endpoint?: string, model?: string, account?: string, status?: string,
   *   prompt_tokens?: number, completion_tokens?: number, images?: number,
   *   duration_ms?: number, stream?: boolean, error?: string }} input
   */
  record(input) {
    const entry = {
      id: crypto.randomUUID(),
      ts: Date.now(),
      endpoint: input.endpoint || "chat",
      model: input.model || "unknown",
      account: input.account || null,
      status: input.status || "ok",
      prompt_tokens: input.prompt_tokens || 0,
      completion_tokens: input.completion_tokens || 0,
      images: input.images || 0,
      duration_ms: Math.max(0, Math.round(input.duration_ms || 0)),
      stream: Boolean(input.stream),
      ...(input.error ? { error: String(input.error).slice(0, 500) } : {}),
    };
    entry.cost = this.costFor(entry.model, {
      prompt: entry.prompt_tokens,
      completion: entry.completion_tokens,
      images: entry.images,
    });

    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) this.logs.shift();
    this.aggregate(entry);
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (err) {
      console.error("[metrics] append failed:", err);
    }
    return entry;
  }

  /**
   * @param {{ limit?: number, endpoint?: string, account?: string, status?: string, model?: string }} [filter]
   */
  list(filter = {}) {
    const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 1000);
    const out = [];
    for (let i = this.logs.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.logs[i];
      if (filter.endpoint && entry.endpoint !== filter.endpoint) continue;
      if (filter.account && entry.account !== filter.account) continue;
      if (filter.status && entry.status !== filter.status) continue;
      if (filter.model && entry.model !== filter.model) continue;
      out.push(entry);
    }
    return out;
  }

  snapshot() {
    const daily = Object.entries(this.byDay)
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-30)
      .map(([date, bucket]) => ({ date, ...bucket }));
    return {
      totals: this.totals,
      byModel: Object.entries(this.byModel)
        .map(([model, bucket]) => ({ model, ...bucket }))
        .sort((a, b) => b.requests - a.requests),
      byAccount: Object.entries(this.byAccount)
        .map(([account, bucket]) => ({ account, ...bucket }))
        .sort((a, b) => b.requests - a.requests),
      daily,
      pricing: this.pricing,
      retained_logs: this.logs.length,
    };
  }
}

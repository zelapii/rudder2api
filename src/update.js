export const UPDATE_MESSAGE =
  "Please update to ensure a smooth experience; the service cannot be used until you perform the update.";

/**
 * Compare two version strings (semver-ish, `v` prefix allowed).
 * @returns {number} 1 if a > b, -1 if a < b, 0 if equal
 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const raw = String(value || "").trim().replace(/^v/i, "");
    const [core, ...rest] = raw.split("-");
    return {
      nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0),
      pre: rest.join("-"),
    };
  };
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.nums.length, right.nums.length);
  for (let i = 0; i < length; i++) {
    const x = left.nums[i] || 0;
    const y = right.nums[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

/**
 * Checks the latest GitHub release and caches the result.
 * Network failures fail open (never lock the service out).
 */
export class UpdateChecker {
  /**
   * @param {ReturnType<import("./config.js").loadConfig>} cfg
   * @param {{ fetchImpl?: typeof fetch, now?: () => number, cacheMs?: number }} [options]
   */
  constructor(cfg, options = {}) {
    this.cfg = cfg;
    this.fetchImpl = options.fetchImpl || fetch;
    this.now = options.now || Date.now;
    this.cacheMs = options.cacheMs ?? 10 * 60 * 1000;
    this.cached = null;
    this.pending = null;
  }

  async check() {
    const current = this.cfg.version;
    if (!this.cfg.updateCheck) {
      return { outdated: false, current, latest: null, checkedAt: this.now(), error: null };
    }
    if (this.cached) {
      const ttl = this.cached.error ? 60_000 : this.cacheMs;
      if (this.now() - this.cached.checkedAt < ttl) return this.cached;
    }
    if (!this.pending) {
      this.pending = this._fetchLatest().finally(() => {
        this.pending = null;
      });
    }
    return this.pending;
  }

  async _fetchLatest() {
    const current = this.cfg.version;
    try {
      const res = await this.fetchImpl(
        `https://api.github.com/repos/${this.cfg.updateRepo}/releases/latest`,
        {
          headers: {
            "user-agent": "rudder2api",
            accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(this.cfg.updateTimeoutMs || 8000),
        },
      );
      if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}`);
      const data = await res.json();
      const latest = String(data.tag_name || data.name || "").replace(/^v/i, "");
      const outdated = Boolean(latest) && compareVersions(latest, current) > 0;
      this.cached = { outdated, current, latest: latest || null, checkedAt: this.now(), error: null };
    } catch (err) {
      this.cached = {
        outdated: false,
        current,
        latest: null,
        checkedAt: this.now(),
        error: err.message || String(err),
      };
    }
    return this.cached;
  }
}

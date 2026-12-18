import { join } from "node:path";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  cookieHeaderFromJar,
  mergeSetCookies,
  normalizeJar,
  pruneJar,
} from "./cookies.js";

/**
 * @typedef {Object} Account
 * @property {string} id
 * @property {string} label
 * @property {Record<string, { value: string, expiresAt?: number }>} cookies
 * @property {string} [userAgent]
 * @property {string} [proxy]
 * @property {boolean} disabled
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} lastUsedAt
 * @property {number} requests
 * @property {number} errors
 * @property {{ status: "unknown" | "ok" | "error", lastError?: string, checkedAt?: number, user?: object }} health
 */

export class AccountStore {
  /** @param {string} dataDir */
  constructor(dataDir) {
    this.file = join(dataDir, "accounts.json");
    /** @type {Account[]} */
    this.accounts = [];
    /** @type {Map<string, number>} */
    this.inflight = new Map();
    this._rr = 0;
    this._saveTimer = null;
    this._dirty = false;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      const list = Array.isArray(raw) ? raw : raw.accounts;
      if (Array.isArray(list)) {
        this.accounts = list.map((a) => this._normalize(a)).filter(Boolean);
      }
    } catch {
      this.accounts = [];
    }
    this.inflight.clear();
  }

  /** @param {any} a */
  _normalize(a) {
    if (!a || typeof a !== "object") return null;
    const cookies = normalizeJar(a.cookies);
    return {
      id: String(a.id || crypto.randomUUID()),
      label: String(a.label || "account"),
      cookies,
      userAgent: a.userAgent ? String(a.userAgent) : undefined,
      proxy: a.proxy ? String(a.proxy) : undefined,
      disabled: Boolean(a.disabled),
      createdAt: Number(a.createdAt) || Date.now(),
      updatedAt: Number(a.updatedAt) || Date.now(),
      lastUsedAt: Number(a.lastUsedAt) || 0,
      requests: Number(a.requests) || 0,
      errors: Number(a.errors) || 0,
      health: {
        status: ["ok", "error"].includes(a.health?.status) ? a.health.status : "unknown",
        lastError: a.health?.lastError ? String(a.health.lastError) : undefined,
        checkedAt: Number(a.health?.checkedAt) || undefined,
        user: a.health?.user && typeof a.health.user === "object" ? a.health.user : undefined,
      },
    };
  }

  persistNow() {
    this._dirty = false;
    const tmp = `${this.file}.tmp`;
    const body = JSON.stringify({ accounts: this.accounts }, null, 2);
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  persist() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      if (this._dirty) {
        try {
          this.persistNow();
        } catch (err) {
          console.error("[accounts] save failed:", err);
        }
      }
    }, 250);
    this._saveTimer.unref?.();
  }

  list() {
    return this.accounts.slice();
  }

  get(id) {
    return this.accounts.find((a) => a.id === id) || null;
  }

  /**
   * @param {{ label?: string, cookies: string | object, userAgent?: string, proxy?: string }} input
   */
  add(input) {
    const now = Date.now();
    /** @type {Account} */
    const account = {
      id: crypto.randomUUID(),
      label: String(input.label || `account-${this.accounts.length + 1}`),
      cookies: normalizeJar(input.cookies),
      userAgent: input.userAgent || undefined,
      proxy: input.proxy || undefined,
      disabled: false,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: 0,
      requests: 0,
      errors: 0,
      health: { status: "unknown" },
    };
    if (!Object.keys(account.cookies).length) {
      throw new Error("cookies are required");
    }
    this.accounts.push(account);
    this.persist();
    return account;
  }

  /**
   * @param {string} id
   * @param {{ label?: string, disabled?: boolean, proxy?: string | null, userAgent?: string | null, cookies?: string | object }} patch
   */
  update(id, patch) {
    const account = this.get(id);
    if (!account) return null;
    if (patch.label !== undefined) account.label = String(patch.label);
    if (patch.disabled !== undefined) account.disabled = Boolean(patch.disabled);
    if (patch.proxy !== undefined) account.proxy = patch.proxy ? String(patch.proxy) : undefined;
    if (patch.userAgent !== undefined) {
      account.userAgent = patch.userAgent ? String(patch.userAgent) : undefined;
    }
    if (patch.cookies !== undefined) account.cookies = normalizeJar(patch.cookies);
    account.updatedAt = Date.now();
    this.persist();
    return account;
  }

  remove(id) {
    const before = this.accounts.length;
    this.accounts = this.accounts.filter((a) => a.id !== id);
    const removed = this.accounts.length !== before;
    if (removed) this.persist();
    return removed;
  }

  /**
   * @param {string} id
   * @param {string[]} setCookies
   */
  mergeCookies(id, setCookies) {
    const account = this.get(id);
    if (!account || !setCookies?.length) return;
    const { changed } = mergeSetCookies(account.cookies, setCookies);
    if (changed) {
      account.updatedAt = Date.now();
      this.persist();
    }
  }

  pruneExpired() {
    let changed = false;
    for (const account of this.accounts) changed = pruneJar(account.cookies) || changed;
    if (changed) this.persist();
    return changed;
  }

  cookieHeader(account) {
    return cookieHeaderFromJar(account.cookies);
  }

  /** @param {Account} account */
  acquire(account) {
    this.inflight.set(account.id, (this.inflight.get(account.id) || 0) + 1);
    account.lastUsedAt = Date.now();
  }

  /** @param {Account} account */
  release(account) {
    const n = (this.inflight.get(account.id) || 1) - 1;
    if (n <= 0) this.inflight.delete(account.id);
    else this.inflight.set(account.id, n);
  }

  /**
   * Round-robin across healthy accounts, preferring the lowest in-flight count.
   * @param {Set<string>} [exclude]
   */
  pick(exclude = new Set()) {
    const eligible = this.accounts.filter(
      (a) => !a.disabled && !exclude.has(a.id) && Object.keys(a.cookies).length > 0,
    );
    if (!eligible.length) return null;

    const healthy = eligible.some((a) => a.health.status !== "error")
      ? eligible.filter((a) => a.health.status !== "error")
      : eligible;
    const minInflight = Math.min(...healthy.map((a) => this.inflight.get(a.id) || 0));
    const candidates = new Set(
      healthy.filter((a) => (this.inflight.get(a.id) || 0) === minInflight),
    );

    for (let i = 0; i < this.accounts.length; i++) {
      const index = (this._rr + i) % this.accounts.length;
      const account = this.accounts[index];
      if (!candidates.has(account)) continue;
      this._rr = (index + 1) % this.accounts.length;
      return account;
    }
    return healthy[0];
  }

  markTest(account, result) {
    account.health = {
      status: result.ok ? "ok" : "error",
      lastError: result.ok ? undefined : String(result.error || "test failed"),
      checkedAt: Date.now(),
      user: result.user || account.health.user,
    };
    this.persist();
  }

  markError(account, message) {
    account.errors += 1;
    account.health = {
      ...account.health,
      status: "error",
      lastError: String(message || "request failed"),
      checkedAt: Date.now(),
    };
    this.persist();
  }

  markOk(account) {
    account.requests += 1;
    if (account.health.status !== "ok") {
      account.health = { ...account.health, status: "ok", lastError: undefined };
    }
    this.persist();
  }
}

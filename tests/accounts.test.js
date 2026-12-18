import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountStore } from "../src/accounts.js";

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "rudder2api-accounts-"));
  try {
    const store = new AccountStore(dir);
    for (const name of ["a", "b", "c"]) {
      store.add({ label: name, cookies: `sid=${name}` });
    }
    return fn(store);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("account pool", () => {
  test("rotates round robin", () => {
    withStore((store) => {
      const order = [];
      for (let i = 0; i < 6; i++) {
        const account = store.pick();
        order.push(account.label);
        store.acquire(account);
        store.release(account);
      }
      expect(order).toEqual(["a", "b", "c", "a", "b", "c"]);
    });
  });

  test("prefers the least busy account", () => {
    withStore((store) => {
      const a = store.pick();
      store.acquire(a);
      expect(a.label).toBe("a");
      const b = store.pick();
      store.acquire(b);
      expect(b.label).toBe("b");
      const c = store.pick();
      store.acquire(c);
      expect(c.label).toBe("c");
      expect(store.pick().label).toBe("a");
    });
  });

  test("honors exclusions and skips disabled accounts", () => {
    withStore((store) => {
      const a = store.pick();
      const b = store.pick(new Set([a.id]));
      expect(b.label).toBe("b");
      store.update(b.id, { disabled: true });
      const c = store.pick(new Set([a.id]));
      expect(c.label).toBe("c");
    });
  });
});

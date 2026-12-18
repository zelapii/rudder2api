import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { AccountStore } from "../src/accounts.js";
import { createApp } from "../src/app.js";
import { UPDATE_MESSAGE, UpdateChecker, compareVersions } from "../src/update.js";

function tempConfig(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rudder2api-update-"));
  return {
    dir,
    cfg: loadConfig({
      RUDDER2API_DATA_DIR: dir,
      RUDDER2API_KEY: "test-key",
      RUDDER2API_UPDATE_CHECK: "1",
      ...extra,
    }),
  };
}

describe("versions", () => {
  test("compares semantic versions", () => {
    expect(compareVersions("0.2.0", "0.1.0")).toBe(1);
    expect(compareVersions("v0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.1.1")).toBe(-1);
    expect(compareVersions("1.0", "0.9.9")).toBe(1);
    expect(compareVersions("0.1.0-beta", "0.1.0")).toBe(-1);
    expect(compareVersions("0.1.0", "0.1.0-beta")).toBe(1);
  });
});

describe("update checker", () => {
  test("detects a newer release and caches it", async () => {
    const { dir, cfg } = tempConfig();
    try {
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        return Response.json({ tag_name: "v99.0.0" });
      };
      const checker = new UpdateChecker(cfg, { fetchImpl });
      const first = await checker.check();
      expect(first.outdated).toBe(true);
      expect(first.latest).toBe("99.0.0");
      await checker.check();
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is not outdated when the release is the same version", async () => {
    const { dir, cfg } = tempConfig();
    try {
      const checker = new UpdateChecker(cfg, {
        fetchImpl: async () => Response.json({ tag_name: `v${cfg.version}` }),
      });
      expect((await checker.check()).outdated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails open when GitHub is unreachable", async () => {
    const { dir, cfg } = tempConfig();
    try {
      const checker = new UpdateChecker(cfg, {
        fetchImpl: async () => {
          throw new Error("network down");
        },
      });
      const result = await checker.check();
      expect(result.outdated).toBe(false);
      expect(result.error).toContain("network down");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("check can be disabled", async () => {
    const { dir, cfg } = tempConfig({ RUDDER2API_UPDATE_CHECK: "0" });
    try {
      let calls = 0;
      const checker = new UpdateChecker(cfg, {
        fetchImpl: async () => {
          calls += 1;
          return Response.json({ tag_name: "v99.0.0" });
        },
      });
      expect((await checker.check()).outdated).toBe(false);
      expect(calls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blocks every API route when outdated", async () => {
    const { dir, cfg } = tempConfig();
    try {
      const store = new AccountStore(cfg.dataDir);
      store.add({ label: "one", cookies: "sid=one" });
      const app = createApp(cfg, {
        store,
        updateChecker: { check: async () => ({ outdated: true, latest: "99.0.0" }) },
      });

      for (const path of ["/v1/models", "/healthz", "/info", "/"]) {
        const res = await app.fetch(
          new Request(`http://local${path}`, {
            headers: { authorization: "Bearer test-key" },
          }),
        );
        expect(res.status).toBe(503);
        const data = await res.json();
        expect(data.error.message).toBe(UPDATE_MESSAGE);
        expect(data.error.code).toBe("update_required");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not block when up to date", async () => {
    const { dir, cfg } = tempConfig();
    try {
      const store = new AccountStore(cfg.dataDir);
      const app = createApp(cfg, {
        store,
        updateChecker: { check: async () => ({ outdated: false, latest: cfg.version }) },
      });
      const res = await app.fetch(new Request("http://local/healthz"));
      expect(res.status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

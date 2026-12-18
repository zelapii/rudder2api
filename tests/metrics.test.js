import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Metrics } from "../src/metrics.js";

describe("metrics", () => {
  test("aggregates, prices and persists logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "rudder2api-metrics-"));
    try {
      const pricing = { m: { input: 1, output: 2, image: 0.5 } };
      const metrics = new Metrics(dir, { pricing });
      metrics.record({
        endpoint: "chat",
        model: "m",
        account: "a",
        prompt_tokens: 1_000_000,
        completion_tokens: 500_000,
      });
      metrics.record({ endpoint: "images", model: "m", account: "a", images: 2 });
      metrics.record({
        endpoint: "chat",
        model: "m",
        account: "b",
        status: "error",
        error: "boom",
      });

      const snapshot = metrics.snapshot();
      expect(snapshot.totals.requests).toBe(3);
      expect(snapshot.totals.errors).toBe(1);
      expect(snapshot.totals.prompt_tokens).toBe(1_000_000);
      expect(snapshot.totals.cost).toBeCloseTo(3);
      expect(snapshot.byModel[0].model).toBe("m");

      expect(metrics.list({ limit: 2 }).length).toBe(2);
      expect(metrics.list({ status: "error" })[0].account).toBe("b");

      const reloaded = new Metrics(dir, { pricing });
      expect(reloaded.snapshot().totals.requests).toBe(3);
      expect(reloaded.snapshot().totals.cost).toBeCloseTo(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

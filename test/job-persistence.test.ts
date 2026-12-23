import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { before, it } from "node:test";
import type { ImageProvider } from "../src/chatgpt/provider.js";
import { JobManager } from "../src/jobs.js";
import { ensureMediaDir, storeImage } from "../src/media.js";
import { makePng } from "./helpers.js";

before(async () => { await ensureMediaDir(); });

it("has the manifest on disk as soon as a job reports COMPLETED", async () => {
  const provider: ImageProvider = {
    generateImages: async (generationId) => [await storeImage(generationId, 0, makePng(32, 32))],
    checkSession: async () => true,
    snapshotProfile: async () => "",
    close: async () => {},
  };
  const manager = new JobManager(provider, { minIntervalMs: 0, maxIntervalMs: 0, usageLimitCooldownMs: 0, sessionRecheckMs: 60000, maxQueueLength: 1 });
  const { generationId } = await manager.submit("chatgpt-web", { prompt: "p", aspect_ratio: "auto", image_count: 1 });
  const deadline = Date.now() + 5000;
  while (manager.get(generationId)?.status !== "COMPLETED") {
    assert.ok(Date.now() < deadline, "job did not complete");
    await new Promise((resolve) => setImmediate(resolve));
  }
  const output = manager.get(generationId)?.outputs?.[0];
  assert.ok(output);
  assert.ok(existsSync(path.join(path.dirname(output.path), `${generationId}.manifest.json`)), "manifest is missing");
});

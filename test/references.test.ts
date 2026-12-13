import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, before, describe, it } from "node:test";
import { normalizeArguments } from "../src/arguments.js";
import type { ImageProvider } from "../src/chatgpt/provider.js";
import { JobManager, type JobManagerOptions } from "../src/jobs.js";
import { ensureMediaDir, storeImage } from "../src/media.js";
import { deleteReference, fetchImageFromUrl, getReference, listReferences, loadReferenceImage, saveReference } from "../src/references.js";
import type { GenerationJob, ImageRequest, StoredOutput } from "../src/types.js";
import { makePng } from "./helpers.js";

before(async () => { await ensureMediaDir(); });

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function fakeFetch(body: Buffer, status = 200): typeof fetch {
  return (async () => new Response(new Uint8Array(body), { status, headers: { "content-length": String(body.length) } })) as typeof fetch;
}

describe("reference_images arguments", () => {
  it("accepts {reference} and {url}", () => {
    const args = normalizeArguments([
      { name: "prompt", value: "p" },
      { name: "reference_images", value: [{ reference: "brand-style" }, { url: "https://example.com/a.png" }] },
    ]);
    assert.deepEqual(args.reference_images, [{ reference: "brand-style" }, { url: "https://example.com/a.png" }]);
  });
  it("rejects mixed or malformed entries", () => {
    const bad = (value: unknown) => () => normalizeArguments([{ name: "prompt", value: "p" }, { name: "reference_images", value: [value] }]);
    assert.throws(bad({ reference: "a", url: "https://x/y.png" }), /exactly one/);
    assert.throws(bad({ reference: "Brand Style" }), /saved reference/);
    assert.throws(bad({ url: "ftp://x/y.png" }), /http\(s\) URL/);
  });
});

describe("saved references", () => {
  it("saves, lists, loads, refuses silent overwrite and deletes", async () => {
    const png = makePng(20, 10);
    const saved = await saveReference("test-brand", png, { source: "test", description: "marca" });
    assert.equal(saved.mimeType, "image/png");
    assert.equal(saved.width, 20);
    assert.ok((await listReferences()).some((reference) => reference.name === "test-brand"));
    const { image } = await loadReferenceImage("test-brand");
    assert.ok(Buffer.from(image.base64, "base64").equals(png));
    await assert.rejects(saveReference("test-brand", png, { source: "test" }), /REFERENCE_EXISTS/);
    const other = makePng(8, 8, [1, 2, 3]);
    await saveReference("test-brand", other, { source: "test", replace: true });
    assert.equal((await getReference("test-brand"))?.width, 8);
    assert.equal(await deleteReference("test-brand"), true);
    await assert.rejects(loadReferenceImage("test-brand"), /REFERENCE_NOT_FOUND/);
  });
  it("rejects bad names and non-images", async () => {
    await assert.rejects(saveReference("../x", makePng(2, 2), { source: "t" }), /INVALID_REFERENCE_NAME/);
    await assert.rejects(saveReference("ok-name", Buffer.from("not an image"), { source: "t" }), /INVALID_REFERENCE/);
  });
});

describe("fetchImageFromUrl", () => {
  it("downloads an https image", async () => {
    const png = makePng(3, 3);
    assert.ok((await fetchImageFromUrl("https://example.com/a.png", fakeFetch(png))).equals(png));
  });
  it("rejects http, credentials, failures and non-images", async () => {
    await assert.rejects(fetchImageFromUrl("http://example.com/a.png", fakeFetch(makePng(2, 2))), /only https/);
    await assert.rejects(fetchImageFromUrl("https://u:p@example.com/a.png", fakeFetch(makePng(2, 2))), /credentials/);
    await assert.rejects(fetchImageFromUrl("https://example.com/a.png", fakeFetch(makePng(2, 2), 403)), /HTTP 403/);
    await assert.rejects(fetchImageFromUrl("https://example.com/a.png", fakeFetch(Buffer.from("<html>"))), /did not return/);
  });
});

describe("JobManager with saved and URL references", () => {
  const options: JobManagerOptions = { minIntervalMs: 0, maxIntervalMs: 0, usageLimitCooldownMs: 60000, sessionRecheckMs: 60000, maxQueueLength: 5 };
  class Provider implements ImageProvider {
    requests: ImageRequest[] = [];
    async generateImages(generationId: string, request: ImageRequest): Promise<StoredOutput[]> {
      this.requests.push(request);
      return [await storeImage(generationId, 0, makePng(16, 16, [9, 9, 9]))];
    }
    async checkSession(): Promise<boolean> { return true; }
    async snapshotProfile(): Promise<string> { return mkdtemp(path.join(os.tmpdir(), "p-")); }
    async close(): Promise<void> {}
  }
  async function settled(manager: JobManager, id: string): Promise<GenerationJob> {
    for (let i = 0; i < 500; i += 1) {
      const job = manager.get(id)!;
      if (job.status !== "QUEUING" && job.status !== "RUNNING") return job;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("stuck");
  }

  it("resolves {reference} and {url} to inline images for the provider", async () => {
    const brand = makePng(12, 12, [10, 20, 30]);
    const remote = makePng(5, 5, [200, 1, 1]);
    await saveReference("job-brand", brand, { source: "test", replace: true });
    globalThis.fetch = fakeFetch(remote);
    const provider = new Provider();
    const manager = new JobManager(provider, options);
    const job = await manager.submit("chatgpt-web", normalizeArguments([
      { name: "prompt", value: "p" },
      { name: "reference_images", value: [{ reference: "job-brand" }, { url: "https://example.com/r.png" }] },
    ]));
    assert.equal((await settled(manager, job.generationId)).status, "COMPLETED");
    const refs = provider.requests[0].references;
    assert.ok(Buffer.from(refs[0].base64, "base64").equals(brand));
    assert.ok(Buffer.from(refs[1].base64, "base64").equals(remote));
    assert.equal(refs[1].mime_type, "image/png");
    await deleteReference("job-brand");
  });

  it("fails fast on an unknown saved reference", async () => {
    const manager = new JobManager(new Provider(), options);
    await assert.rejects(
      manager.submit("chatgpt-web", normalizeArguments([{ name: "prompt", value: "p" }, { name: "reference_images", value: [{ reference: "nope" }] }])),
      /REFERENCE_NOT_FOUND/,
    );
  });
});

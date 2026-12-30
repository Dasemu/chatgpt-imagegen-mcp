import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { declaresIn, downloadResult, downloadTargets, fileArgumentSchema, FileTransferRefusal, InvalidRequestState, MAX_DOWNLOADS, notDeliveredResult, UploadStaging } from "../src/file-transfer.js";
import type { StoredOutput } from "../src/types.js";

process.env.PUBLIC_MEDIA_SIGNING_SECRET ||= "x".repeat(40);
process.env.MCP_PUBLIC_URL = "https://mcp.example.com/mcp/gm";

const envelope = (files: unknown) => ({ "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/files": files } } });
const ctxWith = (files: unknown) => ({ mcpReq: { envelope: envelope(files) } }) as never;
const output = (index: number): StoredOutput => ({
  index, path: `/tmp/a-${index}.png`, filename: `0b8f3c1e-1111-4222-8333-444455556666-${index}.png`,
  mimeType: "image/png", sizeBytes: 1234, sha256: "ab".repeat(32),
});

test("only a call that declares the direction gets it", () => {
  assert.equal(declaresIn(undefined, "download"), false);
  assert.equal(declaresIn({}, "download"), false);
  assert.equal(declaresIn(envelope({ upload: {} }), "download"), false);
  assert.equal(declaresIn(envelope({ download: {} }), "download"), true);
  assert.equal(declaresIn(envelope({ upload: {}, download: {} }), "upload"), true);
  assert.equal(declaresIn(envelope({ download: {}, revision: "99" }), "download"), false);
});

test("file argument schema follows the extension", () => {
  const schema = fileArgumentSchema({ accept: ["image/png"], maxSize: 10 }) as Record<string, any>;
  assert.deepEqual(schema["x-mcp-file"], { accept: ["image/png"], maxSize: 10 });
  assert.deepEqual(schema.required, ["id", "mimeType", "size"]);
});

test("download targets carry size, base64url sha-256 and an omit-credentials signed URL", () => {
  const [target] = downloadTargets([output(0)], "https://mcp.example.com", "0b8f3c1e");
  assert.equal(target.name, "0b8f3c1e-0.png");
  assert.equal(target.size, 1234);
  assert.equal(target.credentials, "omit");
  assert.deepEqual(target.digest, { algorithm: "sha-256", value: Buffer.from("ab".repeat(32), "hex").toString("base64url") });
  assert.match(target.url, /^https:\/\/mcp\.example\.com\/public-media\/.+\?expires=\d{10}&signature=/);
});

test("the download result never repeats the URL outside its target and caps the file count", () => {
  const targets = downloadTargets(Array.from({ length: 12 }, (_, i) => output(i)), "https://mcp.example.com", "x");
  assert.equal(targets.length, MAX_DOWNLOADS);
  const result = downloadResult(targets);
  for (const target of targets) assert.ok(!JSON.stringify(result.content).includes(target.url));
  assert.equal(notDeliveredResult("abc").content[0].text.startsWith("No file was delivered"), true);
});

async function withStaging<T>(run: (staging: UploadStaging, put: (id: string, body: Buffer) => Promise<number>) => Promise<T>): Promise<T> {
  const staging = new UploadStaging(await mkdtemp(path.join(os.tmpdir(), "stage-")));
  await staging.init();
  const app = express();
  app.put("/files/:id", staging.handlePut);
  const server: Server = await new Promise((resolve) => { const s = createServer(app).listen(0, "127.0.0.1", () => resolve(s)); });
  const port = (server.address() as { port: number }).port;
  const put = (id: string, body: Buffer) => new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: `/files/${id}`, method: "PUT", headers: { "Content-Length": body.length } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end(body);
  });
  try { return await run(staging, put); } finally { server.close(); }
}

const file = { id: "f1", name: "a.png", mimeType: "image/png", size: 5 };
const limits = { maxSize: 100 };

test("full upload round trip, single use", async () => {
  await withStaging(async (staging, put) => {
    const pending = await staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, file, limits);
    assert.ok(pending);
    const target = (pending._meta["io.modelcontextprotocol/files"].uploads[0]);
    assert.equal(target.credentials, "omit");
    assert.ok(target.url.startsWith("https://mcp.example.com/mcp/gm/files/"));
    assert.equal(await put(pending.requestState, Buffer.from("hello")), 200);
    const staged = await staging.finishUpload("save", { file }, pending.requestState);
    assert.equal((await readFile(staged)).toString(), "hello");
    await assert.rejects(staging.finishUpload("save", { file }, pending.requestState), InvalidRequestState);
  });
});

test("wrong size, changed arguments, bad digest and replayed PUT are refused", async () => {
  await withStaging(async (staging, put) => {
    const a = (await staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, file, limits))!;
    assert.equal(await put(a.requestState, Buffer.from("too long!")), 400);
    await assert.rejects(staging.finishUpload("save", { file }, a.requestState), FileTransferRefusal);

    const b = (await staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, file, limits))!;
    assert.equal(await put(b.requestState, Buffer.from("hello")), 200);
    assert.equal(await put(b.requestState, Buffer.from("hello")), 404);
    await assert.rejects(staging.finishUpload("save", { file: { ...file, name: "other" } }, b.requestState), InvalidRequestState);

    const withDigest = { ...file, digest: { algorithm: "sha-256" as const, value: createHash("sha256").update("hello").digest("base64url") } };
    const c = (await staging.requestUpload(ctxWith({ upload: {} }), "save", { file: withDigest }, withDigest, limits))!;
    await put(c.requestState, Buffer.from("HELLO"));
    await assert.rejects(staging.finishUpload("save", { file: withDigest }, c.requestState), FileTransferRefusal);
    assert.equal(await put("a".repeat(43), Buffer.from("x")), 404);
  });
});

test("uploads are refused without declaration, over the limit, with the wrong type or with inline data", async () => {
  await withStaging(async (staging) => {
    await assert.rejects(staging.requestUpload(ctxWith({ download: {} }), "save", { file }, file, limits), FileTransferRefusal);
    await assert.rejects(staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, file, { maxSize: 2 }), FileTransferRefusal);
    await assert.rejects(staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, file, { maxSize: 10, accept: ["application/pdf"] }), FileTransferRefusal);
    await assert.rejects(staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, { ...file, data: "x" }, limits), FileTransferRefusal);
    assert.equal(await staging.requestUpload(ctxWith({ upload: {} }), "save", { file }, { ...file, size: 0 }, limits), undefined);
    await writeFile(path.join(staging.dir, "keep"), "x");
  });
});

test("link-based uploads take any size up to the limit and are single use", async () => {
  await withStaging(async (staging, put) => {
    const tooBig = await staging.reserveUpload(8);
    assert.equal(await put(tooBig.upload_id, Buffer.from("123456789")), 413);
    const info = await staging.reserveUpload(8);
    assert.ok(info.upload_url.startsWith("https://mcp.example.com/mcp/gm/files/"));
    await assert.rejects(staging.takeUpload(info.upload_id), FileTransferRefusal);
    assert.equal(await put(info.upload_id, Buffer.from("abc")), 200);
    assert.equal((await readFile(await staging.takeUpload(info.upload_id))).toString(), "abc");
    await assert.rejects(staging.takeUpload(info.upload_id), FileTransferRefusal);
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { callDeclaresDownload, downloadResult, downloadTargets, MAX_DOWNLOADS, notDeliveredResult } from "../src/file-transfer.js";
import type { StoredOutput } from "../src/types.js";

process.env.PUBLIC_MEDIA_SIGNING_SECRET ||= "x".repeat(40);

const meta = (files: unknown) => ({ "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/files": files } } });
const output = (index: number): StoredOutput => ({
  index, path: `/tmp/a-${index}.png`, filename: `0b8f3c1e-1111-4222-8333-444455556666-${index}.png`,
  mimeType: "image/png", sizeBytes: 1234, sha256: "ab".repeat(32),
} as StoredOutput);

test("only a call that declares download gets a file", () => {
  assert.equal(callDeclaresDownload(undefined), false);
  assert.equal(callDeclaresDownload({}), false);
  assert.equal(callDeclaresDownload(meta({ upload: {} })), false);
  assert.equal(callDeclaresDownload(meta({ download: {} })), true);
  assert.equal(callDeclaresDownload(meta({ upload: {}, download: {} })), true);
  assert.equal(callDeclaresDownload(meta({ download: {}, revision: "99" })), false);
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
  const files = result._meta["io.modelcontextprotocol/files"];
  assert.equal(files.downloads.length, MAX_DOWNLOADS);
  for (const target of targets) assert.ok(!JSON.stringify(result.content).includes(target.url));
});

test("undeclared clients are told no file was delivered", () => {
  const result = notDeliveredResult("abc");
  assert.match(result.content[0].text, /No file was delivered/);
  assert.equal("_meta" in result, false);
});

import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type express from "express";
import type { ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import type { StoredOutput } from "./types.js";
import { createPublicMediaUrl } from "./public-media.js";

/**
 * Server side of the MCP "File Uploads and Downloads" extension (io.modelcontextprotocol/files, experimental).
 *
 * Downloads: a tool lists a signed URL under `_meta[FILES].downloads`; the client fetches the bytes itself.
 * The URL must not be repeated anywhere else in the result (the client would drop the file).
 *
 * Uploads: a tool with a file argument is called twice. The first call carries only the file's metadata and
 * is answered with an `input_required` result holding an upload target; the client PUTs the bytes there and
 * calls the tool again with `requestState`. Targets are capability URLs (`<base>/files/<random id>`,
 * `credentials: "omit"`): the id is the credential, so it is random, single use and short lived.
 */
export const FILES_EXTENSION = "io.modelcontextprotocol/files";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const MAX_DOWNLOADS = 10;
const UPLOAD_TTL_MS = 60 * 60 * 1000;

export const filesExtension: ServerExtension = {
  id: FILES_EXTENSION,
  setup(ctx) { ctx.capability({ upload: {} }); },
};

/** True only when this very call declares `upload` or `download` support (revision 2026-07-28 clients). */
export function callDeclares(ctx: Pick<ServerContext, "mcpReq"> | undefined, direction: "upload" | "download"): boolean {
  return declaresIn(ctx?.mcpReq?.envelope, direction);
}

export function declaresIn(envelope: unknown, direction: "upload" | "download"): boolean {
  const files = (envelope as Record<string, any> | undefined)?.[CLIENT_CAPABILITIES]?.extensions?.[FILES_EXTENSION];
  if (!files || typeof files !== "object" || Array.isArray(files)) return false;
  if (files.revision !== undefined) return false; // unknown extension revision: treat as undeclared
  const setting = files[direction];
  return typeof setting === "object" && setting !== null && !Array.isArray(setting);
}

/** The JSON Schema of the `file` argument, as the extension requires it. */
export function fileArgumentSchema(options: { accept?: string[]; maxSize?: number; description?: string } = {}): Record<string, unknown> {
  return {
    type: "object",
    ...(options.description ? { description: options.description } : {}),
    "x-mcp-file": { ...(options.accept ? { accept: options.accept } : {}), ...(options.maxSize ? { maxSize: options.maxSize } : {}) },
    properties: {
      id: { type: "string", minLength: 1, maxLength: 128 },
      name: { type: "string" },
      mimeType: { type: "string" },
      size: { type: "integer", minimum: 0 },
      digest: {
        type: "object",
        properties: { algorithm: { const: "sha-256" }, value: { type: "string" } },
        required: ["algorithm", "value"],
      },
    },
    required: ["id", "mimeType", "size"],
  };
}

export interface FileArgument {
  id: string;
  name?: string;
  mimeType: string;
  size: number;
  digest?: { algorithm: "sha-256"; value: string };
  data?: unknown;
}

export class FileTransferRefusal extends Error {}

interface PendingUpload {
  tool: string;
  args: string;
  /** undefined: link-based upload of any size up to maxSize */
  size?: number;
  maxSize?: number;
  digest?: string;
  expires: number;
  received: boolean;
  used: boolean;
}

export function publicBaseUrlForFiles(): string {
  return (process.env.MCP_PUBLIC_URL || process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${Number(process.env.PORT) || 8088}`).replace(/\/+$/, "");
}

export class UploadStaging {
  readonly dir: string;
  private readonly pending = new Map<string, PendingUpload>();

  constructor(dir = process.env.FILE_STAGING_DIR || path.join(os.tmpdir(), "mcp-files")) { this.dir = dir; }

  async init(): Promise<void> { await mkdir(this.dir, { recursive: true, mode: 0o700 }); }

  private pathFor(id: string): string { return path.join(this.dir, `up-${id}`); }

  private async purge(): Promise<void> {
    const now = Date.now();
    for (const [id, upload] of this.pending) {
      if (upload.expires < now) {
        this.pending.delete(id);
        await unlink(this.pathFor(id)).catch(() => undefined);
      }
    }
  }

  /**
   * First call: validate the file and return the `input_required` result with the upload target,
   * or `undefined` when no bytes are needed (empty file). Throws FileTransferRefusal when it is refused.
   */
  async requestUpload(ctx: ServerContext, tool: string, args: Record<string, unknown>, file: FileArgument, limits: { maxSize: number; accept?: string[] }) {
    await this.purge();
    if (file.data !== undefined) throw new FileTransferRefusal("This tool doesn't take a file's data in the call itself.");
    if (!Number.isInteger(file.size) || file.size < 0) throw new FileTransferRefusal("Invalid file size.");
    if (file.size > limits.maxSize) throw new FileTransferRefusal(`The file is larger than the ${limits.maxSize} byte limit.`);
    if (limits.accept && !limits.accept.includes(file.mimeType) && file.mimeType !== "application/octet-stream") {
      throw new FileTransferRefusal(`Accepted file types: ${limits.accept.join(", ")}.`);
    }
    if (file.size === 0) return undefined;
    if (!callDeclares(ctx, "upload")) throw new FileTransferRefusal("This app can't send files to this connector, so the tool didn't run.");
    const id = randomBytes(32).toString("base64url");
    this.pending.set(id, { tool, args: JSON.stringify(sortKeys(args)), size: file.size, digest: file.digest?.value, expires: Date.now() + UPLOAD_TTL_MS, received: false, used: false });
    return {
      resultType: "input_required" as const,
      requestState: id,
      _meta: { [FILES_EXTENSION]: { uploads: [{ fileId: file.id, url: `${publicBaseUrlForFiles()}/files/${id}`, method: "PUT", headers: { "Content-Type": "application/octet-stream" }, credentials: "omit" }] } },
    };
  }

  /** A one-shot upload URL for clients without file transfer support (the caller PUTs the file with curl). */
  async reserveUpload(maxSize: number) {
    await this.purge();
    const id = randomBytes(32).toString("base64url");
    this.pending.set(id, { tool: "", args: "", maxSize, expires: Date.now() + UPLOAD_TTL_MS, received: false, used: false });
    const url = `${publicBaseUrlForFiles()}/files/${id}`;
    return { upload_id: id, upload_url: url, method: "PUT", max_bytes: maxSize, expires_in_seconds: UPLOAD_TTL_MS / 1000, example: `curl -sf -X PUT --data-binary @FILE '${url}'` };
  }

  /** The staged file of a link-based upload (usable once; delete it when done). */
  async takeUpload(id: string): Promise<string> {
    const upload = this.pending.get(id);
    if (!upload || upload.size !== undefined || upload.used || upload.expires < Date.now()) throw new FileTransferRefusal("Unknown, used or expired upload_id. Call create_upload_url again.");
    if (!upload.received) throw new FileTransferRefusal("Nothing was uploaded to that URL yet. PUT the file first.");
    upload.used = true;
    this.pending.delete(id);
    return this.pathFor(id);
  }

  /** Second call: check what arrived and return the staged file's path (usable once; delete it when done). */
  async finishUpload(tool: string, args: Record<string, unknown>, requestState: string): Promise<string> {
    const upload = this.pending.get(requestState);
    if (!upload || upload.used || upload.expires < Date.now()) throw new InvalidRequestState();
    if (upload.size === undefined || upload.tool !== tool || upload.args !== JSON.stringify(sortKeys(args))) throw new InvalidRequestState();
    upload.used = true;
    const file = this.pathFor(requestState);
    this.pending.delete(requestState);
    const info = upload.received ? await stat(file).catch(() => undefined) : undefined;
    if (!info || info.size !== upload.size) {
      await unlink(file).catch(() => undefined);
      throw new FileTransferRefusal("The file did not arrive. Try the upload again.");
    }
    if (upload.digest) {
      const actual = createHash("sha256").update(await readFile(file)).digest("base64url");
      if (actual !== upload.digest) {
        await unlink(file).catch(() => undefined);
        throw new FileTransferRefusal("The file's SHA-256 does not match its digest.");
      }
    }
    return file;
  }

  /** Express handler of `PUT /files/:id`. */
  readonly handlePut: express.RequestHandler = async (req, res) => {
    const id = String(req.params.id);
    const upload = this.pending.get(id);
    if (!upload || upload.received || upload.used || upload.expires < Date.now()) { res.status(404).json({ error: "not_found" }); return; }
    const length = req.get("content-length");
    const limit = upload.size ?? upload.maxSize ?? 0;
    if (upload.size !== undefined && length !== undefined && length !== String(upload.size)) { res.status(400).json({ error: "size_mismatch" }); return; }
    if (upload.size === undefined && length !== undefined && Number(length) > limit) { res.status(413).json({ error: "too_large" }); return; }
    const target = this.pathFor(id);
    const partial = `${target}.part`;
    let written = 0;
    req.on("data", (chunk: Buffer) => { written += chunk.length; if (written > limit) req.destroy(); });
    try {
      await pipeline(req, createWriteStream(partial, { mode: 0o600 }));
      if ((upload.size !== undefined && written !== upload.size) || written === 0 || written > limit) throw new Error("size_mismatch");
      await rename(partial, target);
    } catch {
      await unlink(partial).catch(() => undefined);
      if (!res.headersSent) res.status(400).json({ error: "size_mismatch" });
      return;
    }
    upload.received = true;
    res.status(200).end();
  };

  async discard(file: string): Promise<void> { await unlink(file).catch(() => undefined); }
}

export class InvalidRequestState extends Error {}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}

// ---- downloads ------------------------------------------------------------------------------------------

function base64Url(hex: string): string | undefined {
  return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, "hex").toString("base64url") : undefined;
}

export interface DownloadTarget {
  name: string;
  mimeType: string;
  size: number;
  digest?: { algorithm: "sha-256"; value: string };
  url: string;
  credentials: "omit";
}

export function downloadTargets(outputs: StoredOutput[], publicBaseUrl: string, baseName: string): DownloadTarget[] {
  return outputs.slice(0, MAX_DOWNLOADS).map((output) => {
    const digest = base64Url(output.sha256);
    const extension = output.filename.split(".").pop();
    return {
      name: `${baseName}-${output.index}.${extension}`,
      mimeType: output.mimeType,
      size: output.sizeBytes,
      ...(digest ? { digest: { algorithm: "sha-256" as const, value: digest } } : {}),
      url: createPublicMediaUrl(output.filename, publicBaseUrl).publicUrl,
      credentials: "omit" as const,
    };
  });
}

export function downloadResult(targets: DownloadTarget[]) {
  const names = targets.map((target) => target.name).join(", ");
  return {
    content: [{ type: "text" as const, text: `Offering ${names} for download.` }],
    _meta: { [FILES_EXTENSION]: { downloads: targets } },
  };
}

export function notDeliveredResult(generationId: string) {
  return {
    content: [{
      type: "text" as const,
      text: `No file was delivered: this client did not declare file download support. Poll query_tasks with generationId ${generationId} and use outputs[].publicUrl instead.`,
    }],
  };
}

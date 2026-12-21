import type { StoredOutput } from "./types.js";
import { createPublicMediaUrl } from "./public-media.js";

/**
 * Server side of the MCP "File Uploads and Downloads" extension (io.modelcontextprotocol/files,
 * experimental): the download half. A tool that hands over a file lists a signed URL under
 * `_meta["io.modelcontextprotocol/files"].downloads`; the client fetches the bytes itself.
 * The URL must not be repeated anywhere else in the result (the client would drop the file).
 */
export const FILES_EXTENSION = "io.modelcontextprotocol/files";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const MAX_DOWNLOADS = 10;

/** True only when this very call declares download support (revision 2026-07-28 clients). */
export function callDeclaresDownload(meta: unknown): boolean {
  const capabilities = (meta as Record<string, any> | undefined)?.[CLIENT_CAPABILITIES];
  const files = capabilities?.extensions?.[FILES_EXTENSION];
  if (!files || typeof files !== "object" || Array.isArray(files)) return false;
  if (files.revision !== undefined) return false; // unknown extension revision: treat as undeclared
  return files.download !== undefined && typeof files.download === "object" && files.download !== null && !Array.isArray(files.download);
}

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

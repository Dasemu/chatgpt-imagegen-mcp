import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { extensionFor, imageDimensions, sniffImageMime } from "./image.js";
import { mediaDir } from "./media.js";
import type { ImageMimeType, InlineReferenceImage } from "./types.js";

/**
 * Saved references: brand images kept under a stable name that never expire with the media
 * retention (MEDIA_RETENTION_HOURS). They live in MEDIA_DIR/references/, which the orphan
 * cleanup never touches, and can be used anywhere a reference image is accepted as
 * {reference: "<name>"}.
 */
export const referencesDir = path.join(mediaDir, "references");
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;

export interface SavedReference {
  name: string;
  filename: string;
  mimeType: ImageMimeType;
  sizeBytes: number;
  sha256: string;
  width?: number;
  height?: number;
  description?: string;
  source: string;
  createdAt: string;
}

export function assertReferenceName(name: string): void {
  if (!NAME.test(name)) throw new Error(`INVALID_REFERENCE_NAME: '${name}' must match ${NAME} (lowercase letters, digits, - and _)`);
}

export async function saveReference(
  name: string, buffer: Buffer, options: { source: string; description?: string; replace?: boolean },
): Promise<SavedReference> {
  assertReferenceName(name);
  if (buffer.length === 0) throw new Error("INVALID_REFERENCE: the image is empty");
  if (buffer.length > MAX_REFERENCE_BYTES) throw new Error("REFERENCE_INPUT_TOO_LARGE: a saved reference must be at most 20 MiB");
  const mimeType = sniffImageMime(buffer);
  if (!mimeType) throw new Error("INVALID_REFERENCE: only PNG, JPEG or WebP images can be saved as references");
  await mkdir(referencesDir, { recursive: true });
  const existing = await getReference(name);
  if (existing && !options.replace) throw new Error(`REFERENCE_EXISTS: '${name}' already exists; pass replace=true to overwrite it`);

  const filename = `${name}.${extensionFor(mimeType)}`;
  const meta: SavedReference = {
    name, filename, mimeType, sizeBytes: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    ...imageDimensions(buffer),
    ...(options.description ? { description: options.description } : {}),
    source: options.source,
    createdAt: new Date().toISOString(),
  };
  const imageTmp = path.join(referencesDir, `.${filename}.${process.pid}.tmp`);
  await writeFile(imageTmp, buffer, { mode: 0o640 });
  await rename(imageTmp, path.join(referencesDir, filename));
  if (existing && existing.filename !== filename) await unlink(path.join(referencesDir, existing.filename)).catch(() => undefined);
  const metaTmp = path.join(referencesDir, `.${name}.json.${process.pid}.tmp`);
  await writeFile(metaTmp, JSON.stringify(meta), { mode: 0o640 });
  await rename(metaTmp, path.join(referencesDir, `${name}.json`));
  return meta;
}

export async function getReference(name: string): Promise<SavedReference | undefined> {
  if (!NAME.test(name)) return undefined;
  try {
    const meta = JSON.parse(await readFile(path.join(referencesDir, `${name}.json`), "utf8")) as SavedReference;
    return meta.name === name ? meta : undefined;
  } catch {
    return undefined;
  }
}

export async function loadReferenceImage(name: string): Promise<{ meta: SavedReference; image: InlineReferenceImage }> {
  const meta = await getReference(name);
  if (!meta) throw new Error(`REFERENCE_NOT_FOUND: no saved reference named '${name}' (see list_references)`);
  const buffer = await readFile(path.join(referencesDir, meta.filename));
  return { meta, image: { base64: buffer.toString("base64"), mime_type: meta.mimeType } };
}

export async function listReferences(): Promise<SavedReference[]> {
  let files: string[];
  try {
    files = await readdir(referencesDir);
  } catch {
    return [];
  }
  const out: SavedReference[] = [];
  for (const file of files) {
    const match = file.match(/^([a-z0-9][a-z0-9_-]{0,63})\.json$/);
    if (!match) continue;
    const meta = await getReference(match[1]);
    if (meta) out.push(meta);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function deleteReference(name: string): Promise<boolean> {
  const meta = await getReference(name);
  if (!meta) return false;
  await unlink(path.join(referencesDir, meta.filename)).catch(() => undefined);
  await unlink(path.join(referencesDir, `${name}.json`)).catch(() => undefined);
  return true;
}

/**
 * Downloads an image from a public URL (signed URLs of other media servers, share links...).
 * HTTPS only unless ALLOW_HTTP_REFERENCE_URLS=true; capped at 20 MiB and 30 s.
 */
export async function fetchImageFromUrl(url: string, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("INVALID_REFERENCE_URL: not a valid URL");
  }
  const allowHttp = process.env.ALLOW_HTTP_REFERENCE_URLS === "true";
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error("INVALID_REFERENCE_URL: only https:// URLs are accepted");
  }
  if (parsed.username || parsed.password) throw new Error("INVALID_REFERENCE_URL: URLs with credentials are not accepted");
  const response = await fetchImpl(parsed, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`REFERENCE_URL_UNAVAILABLE: download failed with HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length"));
  if (declared && declared > MAX_REFERENCE_BYTES) throw new Error("REFERENCE_INPUT_TOO_LARGE: the image at the URL exceeds 20 MiB");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_REFERENCE_BYTES) throw new Error("REFERENCE_INPUT_TOO_LARGE: the image at the URL exceeds 20 MiB");
  if (!sniffImageMime(buffer)) throw new Error("INVALID_REFERENCE_URL: the URL did not return a PNG, JPEG or WebP image");
  return buffer;
}

import { fromJsonSchema, ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callDeclares, downloadResult, downloadTargets, fileArgumentSchema, type FileArgument, FileTransferRefusal, InvalidRequestState, notDeliveredResult, type UploadStaging } from "./file-transfer.js";
import { MODEL, normalizeArguments, resolveModel } from "./arguments.js";
import type { JobManager } from "./jobs.js";
import { maxInlineBytes, outputExists, outputPayload } from "./media.js";
import { publicMediaTtlSeconds } from "./public-media.js";
import { readFile } from "node:fs/promises";
import { deleteReference, fetchImageFromUrl, listReferences, saveReference } from "./references.js";
import { generationWasPurged, loadPersistedJob } from "./media.js";

const maxReferenceUploadBytes = 20 * 1024 * 1024;
const uploadedReferenceInput = fromJsonSchema<{ file: FileArgument; name: string; description?: string; replace?: boolean }>({
  type: "object",
  properties: {
    name: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$", description: "Stable name, e.g. brand-style" },
    file: fileArgumentSchema({ accept: ["image/png", "image/jpeg", "image/webp"], maxSize: maxReferenceUploadBytes, description: "A PNG, JPEG or WebP of up to 20 MiB." }),
    description: { type: "string", maxLength: 500 },
    replace: { type: "boolean", default: false, description: "Overwrite an existing reference with the same name" },
  },
  required: ["name", "file"],
} as never);

function defineTool(server: McpServer, name: string, description: string, shape: z.ZodRawShape, callback: (args: any, ctx: ServerContext) => unknown): void {
  server.registerTool(name, { description, inputSchema: z.object(shape) }, callback as never);
}

const taskTraceIdSchema = z.string().uuid().optional().describe("Optional UUID used to group related calls.");
const referenceImageSchema = z.union([
  z.object({ reference: z.string().min(1).describe("Name of a reference saved with save_reference (never expires)") }),
  z.object({ url: z.string().url().describe("Public https URL of a PNG, JPEG or WebP image") }),
  z.object({ generation_id: z.string().uuid(), index: z.number().int().min(0).optional() }),
  z.object({ base64: z.string().min(1), mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]) }),
]);
const argumentsSchema = z.array(z.object({
  name: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(referenceImageSchema)]),
})).describe("List of {name, value} pairs. See who_am_i for the accepted arguments.");

export function registerTools(server: McpServer, jobs: JobManager, staging: UploadStaging): void {
  const retentionHours = Number(process.env.MEDIA_RETENTION_HOURS) || 168;
  const publicBaseUrl = process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${Number(process.env.PORT) || 8088}`;

  defineTool(server, "who_am_i", "Describe the ChatGPT web image backend: model, accepted arguments, queue and session state.", {
    taskTraceId: taskTraceIdSchema,
  }, async ({ taskTraceId }) => jsonResult({
    service: "ChatGPT Image MCP",
    taskTraceId,
    backend: "chatgpt.com web UI automated with Playwright (unofficial; uses the logged-in account's image quota)",
    workflow: "generate_image returns a generationId immediately; poll query_tasks every 10-20 s. Jobs run one at a time and each image takes roughly 1-3 minutes plus queue time.",
    resultDelivery: {
      default: "outputs[].publicUrl (HMAC-signed, no credentials needed)",
      imageContent: "query_tasks with include_image=true returns the images as MCP image content for visual checks",
      savedReferences: "save_reference keeps a brand/style image under a name that never expires; use reference_images [{reference}]",
      publicUrlTtlSeconds: publicMediaTtlSeconds(),
      inlineBase64: `query_tasks with include_base64=true, up to ${Math.floor(maxInlineBytes / 1024 / 1024)} MiB`,
    },
    generationRetentionHours: retentionHours,
    models: { image: [MODEL] },
    state: jobs.status(),
  }));

  defineTool(server, "generate_image", "Queue an image generation on chatgpt.com and return a generationId immediately. Poll it with query_tasks.", {
    model: z.string().min(1).default(MODEL.name).describe(`Use '${MODEL.name}'.`),
    arguments: argumentsSchema,
    taskTraceId: taskTraceIdSchema,
  }, async ({ model, arguments: inputArguments, taskTraceId }) => {
    try {
      const job = await jobs.submit(resolveModel(model), normalizeArguments(inputArguments), taskTraceId);
      return jsonResult({ generationId: job.generationId, status: job.status, model: job.model, queuePosition: jobs.get(job.generationId)?.queuePosition });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/^([A-Z][A-Z_]+):/)?.[1] ?? "INVALID_REQUEST";
      return jsonResult({ status: "FAILED", error: { code, message } }, true);
    }
  });

  defineTool(server, "query_tasks", "Poll an image generation. COMPLETED results include outputs[].publicUrl (expiring signed URL) that can be passed to other tools directly.", {
    generationId: z.string().uuid(),
    taskTraceId: taskTraceIdSchema,
    include_base64: z.boolean().default(false).describe("Default false. Set true only when the image bytes are needed inline as text."),
    include_image: z.boolean().default(false).describe("Set true to also return the generated images as MCP image content, so the client can look at them directly (quality check) without decoding base64."),
  }, async ({ generationId, taskTraceId, include_base64, include_image }) => {
    const job = jobs.get(generationId);
    if (!job) return jsonResult({ generationId, status: "FAILED", error: { code: "JOB_NOT_FOUND", message: "Unknown or expired generationId", retryable: false } }, true);
    if (taskTraceId && job.taskTraceId && taskTraceId !== job.taskTraceId) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "TRACE_ID_MISMATCH", message: "taskTraceId does not match this generation", retryable: false } }, true);
    }
    const payload: Record<string, unknown> = {
      generationId: job.generationId, taskTraceId: job.taskTraceId, status: job.status, model: job.model,
      ...(job.queuePosition ? { queuePosition: job.queuePosition } : {}),
      createdAt: job.createdAt, startedAt: job.startedAt, completedAt: job.completedAt,
    };
    if (job.status === "FAILED") payload.error = job.error;
    if (job.status === "COMPLETED" && job.outputs) {
      if (!(await Promise.all(job.outputs.map(outputExists))).every(Boolean)) {
        return jsonResult({ ...payload, status: "FAILED", error: { code: "MEDIA_EXPIRED", message: "Generated media is no longer available", retryable: false } }, true);
      }
      payload.outputs = await outputPayload(job.outputs, publicBaseUrl, include_base64);
      if (include_image) {
        const images: ImageContent[] = [];
        for (const output of job.outputs) {
          if (output.sizeBytes > maxImageContentBytes) {
            payload.imageContentSkipped = `output ${output.index} is larger than ${maxImageContentBytes} bytes; use publicUrl`;
            continue;
          }
          images.push({ type: "image", data: (await readFile(output.path)).toString("base64"), mimeType: output.mimeType });
        }
        return { content: [{ type: "text", text: JSON.stringify(payload) }, ...images] };
      }
    }
    return jsonResult(payload, job.status === "FAILED");
  });

  defineTool(server, "get_file", "Hand a completed generation's file(s) to the client as a file download (MCP file transfers extension). Use after query_tasks reports COMPLETED. Clients without file download support get a message pointing to outputs[].publicUrl instead.", {
    generationId: z.string().uuid(),
    index: z.number().int().min(0).optional().describe("Zero-based output index; omit to download every output (max 10)."),
    taskTraceId: taskTraceIdSchema,
  }, async ({ generationId, index, taskTraceId }, extra) => {
    const job = jobs.get(generationId) ?? await loadPersistedJob(generationId);
    if (!job) return jsonResult({ generationId, status: "FAILED", error: { code: "JOB_NOT_FOUND", message: "Unknown or expired generationId", retryable: false } }, true);
    if (taskTraceId && job.taskTraceId && taskTraceId !== job.taskTraceId) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "TRACE_ID_MISMATCH", message: "taskTraceId does not match this generation", retryable: false } }, true);
    }
    if (job.status !== "COMPLETED" || !job.outputs) {
      return jsonResult({ generationId, status: job.status, error: { code: "NOT_COMPLETED", message: "The generation has no files yet; poll query_tasks until COMPLETED", retryable: true } }, true);
    }
    const selected = index === undefined ? job.outputs : job.outputs.filter((output) => output.index === index);
    if (selected.length === 0) return jsonResult({ generationId, status: "FAILED", error: { code: "OUTPUT_NOT_FOUND", message: `No output with index ${index}`, retryable: false } }, true);
    if (!(await Promise.all(selected.map(outputExists))).every(Boolean)) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "MEDIA_EXPIRED", message: "Generated media is no longer available", retryable: false } }, true);
    }
    if (!callDeclares(extra, "download")) return notDeliveredResult(generationId);
    return downloadResult(downloadTargets(selected, publicBaseUrl, generationId.slice(0, 8)));
  });

  defineTool(server, "save_reference", "Save an image as a named reference that never expires (unlike generations, which are purged after MEDIA_RETENTION_HOURS). Use it for brand/style images, then pass reference_images [{reference: \"<name>\"}]. Source: a completed generation ({generation_id, index}) or a public https image URL.", {
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).describe("Stable name, e.g. brand-style"),
    generation_id: z.string().uuid().optional(),
    index: z.number().int().min(0).default(0),
    url: z.string().url().optional(),
    description: z.string().max(500).optional(),
    replace: z.boolean().default(false).describe("Overwrite an existing reference with the same name"),
  }, async ({ name, generation_id, index, url, description, replace }) => {
    try {
      if (Boolean(generation_id) === Boolean(url)) throw new Error("INVALID_REQUEST: pass exactly one of generation_id or url");
      let buffer: Buffer;
      let source: string;
      if (generation_id) {
        const job = jobs.get(generation_id) ?? await loadPersistedJob(generation_id);
        if (!job) throw new Error(await generationWasPurged(generation_id) ? "REFERENCE_GENERATION_EXPIRED: that generation has expired" : "REFERENCE_GENERATION_NOT_FOUND: unknown generation_id");
        const output = job.outputs?.find((candidate) => candidate.index === index);
        if (job.status !== "COMPLETED" || !output) throw new Error(`REFERENCE_GENERATION_NOT_COMPLETED: generation has status ${job.status} or no output ${index}`);
        buffer = await readFile(output.path);
        source = `generation ${generation_id}#${index}`;
      } else {
        buffer = await fetchImageFromUrl(url!);
        source = `url ${new URL(url!).host}`;
      }
      const saved = await saveReference(name, buffer, { source, description, replace });
      return jsonResult({ saved: { ...saved } });
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool("upload_reference", { inputSchema: uploadedReferenceInput, annotations: { title: "Upload a reference image", readOnlyHint: false, destructiveHint: true }, description: "Save an image the user attached in Claude (MCP file upload) as a named reference that never expires, then pass reference_images [{reference: \"<name>\"}]. PNG, JPEG or WebP up to 20 MiB. Needs a client with file upload support; otherwise use save_reference with a url or generation." }, (async ({ name, file, description, replace }: { name: string; file: FileArgument; description?: string; replace?: boolean }, ctx: ServerContext) => {
    try {
      const args = { name, file, description, replace };
      const state = ctx.mcpReq.requestState<string>();
      if (state === undefined) {
        const pending = await staging.requestUpload(ctx, "upload_reference", args, file, { maxSize: maxReferenceUploadBytes, accept: ["image/png", "image/jpeg", "image/webp"] });
        if (pending) return pending;
        return errorResult(new Error("INVALID_REFERENCE: the image is empty"));
      }
      const staged = await staging.finishUpload("upload_reference", args, state);
      try {
        const saved = await saveReference(name, await readFile(staged), { source: `upload ${file.name ?? file.id}`, description, replace });
        return jsonResult({ saved: { ...saved } });
      } finally {
        await staging.discard(staged);
      }
    } catch (error) {
      if (error instanceof InvalidRequestState) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid or expired requestState");
      if (error instanceof FileTransferRefusal) return jsonResult({ status: "FAILED", error: { code: "UPLOAD_REFUSED", message: error.message } }, true);
      return errorResult(error);
    }
  }) as never);

  server.registerTool("create_upload_url", { inputSchema: z.object({}), description: "Get a one-shot URL (valid for an hour, up to 20 MiB) to which a local PNG/JPEG/WebP is sent with a plain HTTP PUT, e.g. `curl -sf -X PUT --data-binary @ref.png '<upload_url>'`, without passing the bytes through the chat. Then call claim_uploaded_reference with the returned upload_id. Works with any client that can run curl; no MCP file transfer support or connector approval needed." }, (async () => {
    try { return jsonResult(await staging.reserveUpload(maxReferenceUploadBytes)); } catch (error) { return errorResult(error); }
  }) as never);

  defineTool(server, "claim_uploaded_reference", "Save the image PUT to a create_upload_url URL as a named reference that never expires, then pass reference_images [{reference: \"<name>\"}]. PNG, JPEG or WebP up to 20 MiB.", {
    upload_id: z.string().min(32).max(128),
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).describe("Stable name, e.g. brand-style"),
    description: z.string().max(500).optional(),
    replace: z.boolean().default(false).describe("Overwrite an existing reference with the same name"),
  }, async ({ upload_id, name, description, replace }) => {
    try {
      const staged = await staging.takeUpload(upload_id);
      try {
        const saved = await saveReference(name, await readFile(staged), { source: "upload link", description, replace });
        return jsonResult({ saved: { ...saved } });
      } finally {
        await staging.discard(staged);
      }
    } catch (error) {
      if (error instanceof FileTransferRefusal) return jsonResult({ status: "FAILED", error: { code: "UPLOAD_REFUSED", message: error.message } }, true);
      return errorResult(error);
    }
  });

  defineTool(server, "list_references", "List saved references (name, size, dimensions, sha256, source).", {}, async () => jsonResult({ references: await listReferences() }));

  defineTool(server, "delete_reference", "Delete a saved reference by name.", {
    name: z.string().min(1),
  }, async ({ name }) => jsonResult({ name, deleted: await deleteReference(name) }));

  defineTool(server, "check_session", "Open chatgpt.com with the server's browser profile and report whether it is logged in. Waits for any running generation first.", {
    taskTraceId: taskTraceIdSchema,
  }, async ({ taskTraceId }) => {
    try {
      const loggedIn = await jobs.checkSession();
      return jsonResult({ taskTraceId, loggedIn, ...(loggedIn ? {} : { action: "An operator must stop the service and run `npm run login` (see docs/chatgpt-session.md)." }) }, !loggedIn);
    } catch (error) {
      return jsonResult({ taskTraceId, loggedIn: false, error: { code: "BROWSER_ERROR", message: error instanceof Error ? error.message : String(error) } }, true);
    }
  });

  defineTool(server, "get_usage", "Return process-local generation counters, queue length and circuit-breaker state.", {
    taskTraceId: taskTraceIdSchema,
  }, async ({ taskTraceId }) => jsonResult({ taskTraceId, ...jobs.usage() }));
}

type ImageContent = { type: "image"; data: string; mimeType: string };
const maxImageContentBytes = Math.floor((Number(process.env.MAX_IMAGE_CONTENT_MB) || 4.5) * 1024 * 1024);

function errorResult(error: unknown): ReturnType<typeof jsonResult> {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.match(/^([A-Z][A-Z_]+):/)?.[1] ?? "INVALID_REQUEST";
  return jsonResult({ status: "FAILED", error: { code, message } }, true);
}

function jsonResult(payload: Record<string, unknown>, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) };
}

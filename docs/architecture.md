# Architecture

```
MCP client ──POST /mcp──▶ tools.ts ──▶ JobManager (serial queue, pacing, circuit breaker)
                                              │
                                              ▼
                                   ChatGptImageProvider ──▶ BrowserSession (persistent Chromium profile)
                                              │                         │
                                              ▼                         ▼
                                   media.ts (disk + manifests)     chatgpt.com
```

## Generation flow (one image)

1. Open `CHATGPT_URL` (a new empty chat). Fail with `SESSION_NOT_READY` if login markers are visible.
2. Record the image `src`s already on the page (baseline).
3. Upload reference images through the hidden file input and wait for the upload to finish.
4. Type the wrapped prompt (`src/chatgpt/prompts.ts`) into the composer and send it.
5. Wait for the turn: the stop button appears and then stays gone for two polls.
6. Wait for a new image outside the user message, at least 256 px per side, fully loaded, with a `src` that stays the same for 3 polls and no "creating image" text. ChatGPT shows blurred partial previews first, so the first image seen is not the final one.
7. Download it through the browser request context (it carries the session cookies), validate size and format, store it as `<generationId>-<index>.<ext>`.

Transient failures (`TURN_TIMED_OUT`, `UI_CHANGED`, `NO_IMAGE_RETURNED`, `BROWSER_ERROR`, generic ChatGPT errors) are retried up to `CHATGPT_RETRIES` times, each in a new chat with a growing pause (`CHATGPT_RETRY_DELAY_SECONDS × attempt`); a crashed browser is relaunched first. Usage limits, lost sessions and content-policy refusals fail immediately. The final error message says how many attempts were made.

Failures that survive the retries and look like frontend changes can trigger a codex self-heal run that opens a pull request ([selfheal.md](selfheal.md)).

`image_count > 1` repeats this in a new chat per image. Every job runs alone because the profile can only be used by one browser.

## Lineage

Ported from an earlier internal `imagegen` package (Python, branch `legacy/whatsapp-mockup`): selectors as ordered fallback lists, the persistent profile with a manual login, turn detection through the stop button, usage-limit detection by text, downloads through `page.request`, HTML diagnostics and random pacing. The MCP surface, media storage and signed URLs follow media-mcp so clients can switch backends.

Changes from Prospect:
- Limit and error texts are matched only against error banners and the assistant reply, never against the whole page. The user's prompt is on the page too.
- The final image is detected by `src` stability, and uploaded references are excluded.
- A circuit breaker rejects new jobs right away, instead of the queue sleeping for an hour.


## File downloads (MCP files extension)

`get_file` hands a completed generation to the client as a file download, following the experimental MCP extension `io.modelcontextprotocol/files` (`downloads` in the result `_meta`). It returns the same HMAC-signed `/public-media/` URL that `query_tasks` exposes, with `size`, base64url SHA-256 and `credentials: "omit"`; the URL is not repeated in the result text.

- The file is only offered when the call itself declares `download` in `params._meta["io.modelcontextprotocol/clientCapabilities"]` (MCP revision 2026-07-28 clients). Other clients get a text result saying no file was delivered, pointing to `outputs[].publicUrl`.
- Claude only transfers files for connectors added from the Connectors Directory whose file hosts Anthropic approved. The host of `PUBLIC_BASE_URL` must be one of them.
- With remote-mcp-manager only `/mcp` (and `/files/<id>`) is proxied, so `PUBLIC_BASE_URL` must point at a host that serves `/public-media/` directly.

### File uploads

`upload_reference(name, file)` receives an image the user attached in Claude (PNG, JPEG or WebP, up to 20 MiB) and saves it as a named reference that never expires, usable as `reference_images [{reference: "<name>"}]`.

1. First call: the client sends only the file's metadata; the server answers `input_required` with an upload target `$MCP_PUBLIC_URL/files/<random id>` (`PUT`, `credentials: "omit"`).
2. The client PUTs the bytes there. `UploadStaging` (`src/file-transfer.ts`) accepts exactly the declared size, once, within an hour.
3. Second call (same arguments + `requestState`): size, digest and image type are checked, the reference is saved and the staged copy deleted.

The server now runs on the MCP TypeScript SDK 2.x (`@modelcontextprotocol/server`) and still answers 2025-era clients statelessly. `MCP_PUBLIC_URL` (falls back to `PUBLIC_BASE_URL`, e.g. `https://host/chatgptimagegen`) must be a host Anthropic approved for the connector; the existing nginx `location /chatgptimagegen/` already forwards `/files/<id>` (no bearer token needed: the id is the credential). `FILE_STAGING_DIR` defaults to `$TMPDIR/mcp-files`.

### Link-based transfers (no extension, no approval)

Claude only uses the extension for connectors from its directory with approved hosts. Any other client can use plain URLs through the same staging area: `create_upload_url()` returns a one-shot `upload_url` (an hour, up to 20 MiB) and an `upload_id`; send the file with `curl -sf -X PUT --data-binary @ref.png '<upload_url>'` and call `claim_uploaded_reference(upload_id, name)`, which saves it as a named reference like `upload_reference`. Downloads need no extension either: `query_tasks` already returns an expiring signed `outputs[].publicUrl`.

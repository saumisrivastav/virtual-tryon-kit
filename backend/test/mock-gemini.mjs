// Mock Gemini generateContent API + mock Shopify CDN, for offline testing of
// the VTO Cloud Function. Started automatically by ./test/run-tests.sh.
//
// The @google/genai SDK reads GOOGLE_GEMINI_BASE_URL from the environment, so
// the harness redirects the real client here without the shipped code needing
// a test-only escape hatch.
//
// Endpoints:
//   GET  /cdn/garment*                     -> a tiny valid JPEG (a product image)
//   GET  /cdn/missing*                     -> 404 (exercises the optional-back path)
//   POST /<version>/models/<m>:generateContent -> records the request, returns an image
//   GET  /__calls                          -> {generate, lastBody} for assertions
//   POST /__reset                          -> zero the counters
//
// Behaviour triggers, matched against the request:
//   model contains "-missing"                 -> 404 NOT_FOUND (fallback-model path)
//   prompt contains "FRONTFAIL"               -> 500
//   prompt contains "BACKFAIL", back view     -> 500
//   prompt contains "TRIGGER_MODERATION_BLOCK"-> 200 with finishReason IMAGE_SAFETY
//                                                and no image part (the real block shape)
//   prompt contains "TRIGGER_NO_IMAGE"        -> 200 with finishReason NO_IMAGE
//   prompt contains "GEMINI_DOWN"             -> 503 UNAVAILABLE (exercises failover)
//   prompt contains "GEMINI_FLAKY"            -> 503 for the FIRST such call since the
//                                                last reset, an image after that (a
//                                                blip that a retry outlasts)
//   prompt contains "MODEL_MISSING"           -> 404 for the 3.x model only, so the
//                                                within-Gemini hop to 2.5 succeeds
//   prompt contains "ALL_MODELS_MISSING"      -> 404 for every model, so the hop is
//                                                exhausted and the router leaves Gemini
//   prompt contains "SLOW_RENDER"             -> the normal image, SLOW_MS late: a
//                                                generation still in flight when a
//                                                rating for it arrives
//   GET /cdn/slow-missing*                    -> 404, SLOW_MS late: a product image
//                                                failure still in flight
//
//   POST /v1/images/edits  -> the OpenAI fallback. Records separately, so a test
//                             can assert which provider actually served a call.
//                             A body containing "OPENAI_DOWN" -> 500.
//                             A body containing "OPENAI_NO_CREDITS" -> 429
//                             insufficient_quota (an account out of credits).
//
// Redirects, for the SSRF guard's per-hop re-validation:
//   GET /cdn/redirect-ok    -> 302 to /cdn/garment.jpg (allowed, must be followed)
//   GET /cdn/redirect-out   -> 302 to /garment-offlist.jpg — same host, outside
//                              /cdn/, so the guard must refuse it WITHOUT fetching.
//                              Hits on it are counted in `offlistHits`.
//   GET /cdn/redirect-loop  -> 302 to itself (too many redirects)
//   GET /cdn/redirect-admin -> 302 to https://admin.shopify.com/ (refused pre-fetch)
//
// Storage test hooks (the GCS emulation itself is further down):
//   POST /__put?bucket=&name=&at=<ISO>   store the request body as an object, with
//                                        that timeCreated — plants an OLD look
//   POST /__tombstone_on_write?id=<id>   the next upload of looks/<id>/thumb.webp
//                                        also creates hidden/<id> in that bucket:
//                                        a thumbs-down landing mid-save. <id> is
//                                        the path segment, i.e. the lookId
//   GET  /__calls                        also reports gcsWritesByBucket,
//                                        gcsObjects ("<bucket>/<name>") and
//                                        mediaReads ("<bucket>/<name>" -> how many
//                                        times its BYTES were downloaded)
// Custom object metadata (the resource's `metadata` map) is kept as uploaded and
// returned by getMetadata(); objects planted with /__put have none, like
// objects written by code that never set any.
import http from "node:http";
import { createHash } from "node:crypto";
// The storage client verifies every upload against a checksum it computes
// locally, and DELETES the object when it disagrees — so the mock has to return
// a real crc32c, not a stub. Borrowed from the library under test rather than
// reimplemented, because a hand-rolled CRC32C that is subtly wrong would look
// exactly like the bug it is meant to catch.
import { CRC32C } from "@google-cloud/storage";

// A real 1x1 JPEG. The function now sniffs magic bytes on the customer photo,
// so the fixtures have to be genuine images rather than arbitrary base64.
// test/run-tests.sh carries the same literal for the person fixture — it cannot
// import it from here, because importing this module binds the mock's port.
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64"
);

// A real 1x1 PNG. Gemini always returns PNG, and the function transcodes it
// with sharp — which needs a genuinely decodable image, not a placeholder.
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const PORT = Number(process.env.MOCK_PORT || 8100);
export const calls = {
  generate: 0, openai: 0, gcsWrites: 0, lastBody: null, lastOpenAI: null, lastGcsName: null,
  offlistHits: 0, lastGlob: null, listCalls: 0, gcsWritesByBucket: {}, flakyHits: 0, mediaReads: {},
};
// How late the SLOW_ fixtures answer.
const SLOW_MS = Number(process.env.MOCK_SLOW_MS || 1500);
// In-memory object store: "<bucket>/<name>" -> { data, at, gen }
const gcs = new Map();
// GCS object generations are a number that changes on every write; the
// idempotency claim's preconditions (ifGenerationMatch) compare against it.
let nextGen = 1;
// looks/<id>/thumb.webp uploads that should also plant hidden/<id>.
const tombstoneOnWrite = new Set();

function objectMeta(bucket, name, v) {
  return {
    kind: "storage#object", bucket, name,
    size: String(v.data.length), generation: String(v.gen), metageneration: "1",
    timeCreated: v.at, updated: v.at,
    // As uploaded (the metadata part of the multipart body), so the suite can
    // assert how long a public object may be cached after it is deleted.
    ...(v.cacheControl ? { cacheControl: v.cacheControl } : {}),
    // Custom metadata, as uploaded.
    ...(v.custom ? { metadata: v.custom } : {}),
  };
}

function jsonError(res, code, status, message) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, message, status } }));
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = req.url || "";
    const slow = (req.method === "GET" && url.startsWith("/cdn/slow-"))
      || (req.method === "POST" && url.includes(":generateContent") && Buffer.concat(chunks).includes("SLOW_RENDER"));
    if (slow) setTimeout(() => route(req, res, chunks), SLOW_MS);
    else route(req, res, chunks);
  });
});

function route(req, res, chunks) {
    const url = req.url || "";
    if (req.method === "GET" && url.startsWith("/cdn/slow-missing")) {
      res.writeHead(404);
      return res.end("nope, eventually");
    }

    if (req.method === "GET" && url.startsWith("/cdn/redirect-")) {
      const to = {
        "/cdn/redirect-ok": "/cdn/garment.jpg",
        "/cdn/redirect-out": "/garment-offlist.jpg",
        "/cdn/redirect-loop": "/cdn/redirect-loop",
        "/cdn/redirect-admin": "https://admin.shopify.com/store/x/products.json",
      }[url.split("?")[0]];
      if (to) { res.writeHead(302, { location: to }); return res.end(); }
    }
    // Served like an image on purpose: if the guard ever follows a redirect
    // here, the fetch SUCCEEDS, so only the hit counter can catch it.
    if (req.method === "GET" && url.startsWith("/garment-offlist")) calls.offlistHits += 1;

    // Served under /cdn/ to mirror the real storefront, whose product images
    // live at https://<shop-domain>/cdn/shop/files/... — the shape the SSRF
    // guard's storefront branch has to accept.
    if (req.method === "GET" && (url.startsWith("/cdn/garment") || url.startsWith("/garment"))) {
      res.writeHead(200, { "content-type": "image/jpeg" });
      return res.end(TINY_JPEG);
    }
    if (req.method === "GET" && (url.startsWith("/cdn/missing") || url.startsWith("/missing"))) {
      res.writeHead(404);
      return res.end("nope");
    }
    if (req.method === "GET" && url.startsWith("/__calls")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...calls, gcsObjects: [...gcs.keys()] }));
    }
    if (req.method === "POST" && url.startsWith("/__reset")) {
      calls.generate = 0;
      calls.openai = 0;
      calls.gcsWrites = 0;
      calls.lastBody = null;
      calls.lastOpenAI = null;
      calls.lastGcsName = null;
      calls.offlistHits = 0;
      calls.lastGlob = null;
      calls.listCalls = 0;
      calls.gcsWritesByBucket = {};
      calls.flakyHits = 0;
      calls.mediaReads = {};
      tombstoneOnWrite.clear();
      gcs.clear();
      res.writeHead(200);
      return res.end("ok");
    }

    if (req.method === "POST" && url.startsWith("/__put")) {
      const qs = new URL("http://x" + url).searchParams;
      gcs.set(`${qs.get("bucket")}/${qs.get("name")}`, {
        data: Buffer.concat(chunks), at: qs.get("at") || new Date().toISOString(), gen: nextGen++,
      });
      res.writeHead(200);
      return res.end("ok");
    }
    if (req.method === "POST" && url.startsWith("/__tombstone_on_write")) {
      tombstoneOnWrite.add(new URL("http://x" + url).searchParams.get("id") || "");
      res.writeHead(200);
      return res.end("ok");
    }

    if (req.method === "POST" && url.includes(":generateContent")) {
      calls.generate += 1;

      // The model is in the path: /v1beta/models/<model>:generateContent
      const model = decodeURIComponent(url.match(/models\/([^:?]+):generateContent/)?.[1] || "");

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return jsonError(res, 400, "INVALID_ARGUMENT", "request body was not JSON");
      }

      const parts = body?.contents?.[0]?.parts || [];
      const prompt = parts.find((p) => typeof p.text === "string")?.text || "";
      const inline = parts.filter((p) => p.inlineData);
      // generationConfig is where the SDK lands imageConfig/thinkingConfig on
      // the wire; asserting on it here is what stops those silently going
      // missing after an SDK bump.
      const gen = body?.generationConfig || {};

      calls.lastBody = {
        model,
        partsCount: parts.length,
        inlineCount: inline.length,
        personMime: inline[0]?.inlineData?.mimeType || null,
        garmentMime: inline[1]?.inlineData?.mimeType || null,
        aspectRatio: gen.imageConfig?.aspectRatio ?? null,
        imageSize: gen.imageConfig?.imageSize ?? null,
        thinkingLevel: gen.thinkingConfig?.thinkingLevel ?? null,
        responseModalities: (gen.responseModalities || []).join(","),
        safetyCount: (body?.safetySettings || []).length,
        promptBytes: prompt.length,
        // Surfaced so the suite can assert the fit context actually reaches
        // the model rather than being silently dropped in sanitisation.
        fitSection: /FIT AND SIZING:/.test(prompt) ? prompt.split("FIT AND SIZING:")[1].split("\n\nPOSE:")[0] : "",
        // Which prompt family reached the model. Keys on a heading only the
        // lower-body prompts carry; test/unit.mjs asserts it is absent from the
        // top prompts, so the two cannot drift apart silently.
        garmentKind: /THE CUSTOMER'S OWN TOP/.test(prompt) ? "bottom" : "top",
      };
      console.log("[mock] generateContent #" + calls.generate + " " + JSON.stringify({ model, parts: parts.length }));

      if (model.includes("-missing")) {
        return jsonError(res, 404, "NOT_FOUND", `models/${model} is not found for API version v1beta`);
      }
      // A withdrawn/renamed primary. 404s the 3.x model but serves 2.5, so the
      // within-Gemini hop can be exercised per-request instead of needing a
      // second function instance started with a bogus VTO_MODEL.
      if (prompt.includes("ALL_MODELS_MISSING") || (prompt.includes("MODEL_MISSING") && !model.includes("2.5"))) {
        return jsonError(res, 404, "NOT_FOUND", `models/${model} is not found for API version v1beta`);
      }
      if (prompt.includes("FRONTFAIL")) {
        return jsonError(res, 500, "INTERNAL", "internal error");
      }
      // Keys on the back prompt's unique heading. A naive /back/i would match
      // the front prompt too — it says "background". test/unit.mjs asserts this
      // heading is in the back prompt and absent from the front one, so the two
      // cannot drift apart silently.
      if (prompt.includes("BACKFAIL") && /BACK-VIEW PRODUCT ACCURACY/.test(prompt)) {
        return jsonError(res, 500, "INTERNAL", "internal error");
      }
      // A Gemini safety block is a 200 with no image part, not an HTTP error.
      if (prompt.includes("TRIGGER_MODERATION_BLOCK")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          candidates: [{
            content: { role: "model", parts: [{ text: "I can't help with that." }] },
            finishReason: "IMAGE_SAFETY",
            safetyRatings: [{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", probability: "HIGH" }],
          }],
          usageMetadata: { promptTokenCount: 1200, totalTokenCount: 1200 },
        }));
      }
      if (prompt.includes("GEMINI_DOWN")) {
        return jsonError(res, 503, "UNAVAILABLE", "The model is overloaded. Please try again later.");
      }
      if (prompt.includes("GEMINI_FLAKY") && calls.flakyHits++ === 0) {
        return jsonError(res, 503, "UNAVAILABLE", "The model is overloaded. Please try again later.");
      }
      if (prompt.includes("TRIGGER_NO_IMAGE")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          candidates: [{ content: { role: "model", parts: [] }, finishReason: "NO_IMAGE" }],
          usageMetadata: { promptTokenCount: 1200, totalTokenCount: 1200 },
        }));
      }

      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        candidates: [{
          content: {
            role: "model",
            parts: [
              // A 3.x interim reasoning part. The function must skip it and
              // take the final image, so it is always present in the mock.
              { thought: true, inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } },
              { inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } },
            ],
          },
          finishReason: "STOP",
        }],
        usageMetadata: { promptTokenCount: 2923, candidatesTokenCount: 1204, totalTokenCount: 4127 },
      }));
    }

    // ── OpenAI fallback ────────────────────────────────────────────────────
    // Multipart, not JSON, so the fields are read out of the raw body the way
    // the OpenAI SDK sends them.
    if (req.method === "POST" && url.includes("/images/edits")) {
      calls.openai += 1;
      const raw = Buffer.concat(chunks).toString("latin1");
      const field = (k) => (raw.match(new RegExp('name="' + k + '"\\r\\n\\r\\n([^\\r]*)')) || [])[1] || null;
      calls.lastOpenAI = {
        model: field("model"),
        size: field("size"),
        quality: field("quality"),
        outputFormat: field("output_format"),
        inputFidelity: field("input_fidelity"),
        imageParts: (raw.match(/name="image\[\]"/g) || raw.match(/name="image"/g) || []).length,
      };
      console.log("[mock] openai images.edits #" + calls.openai + " " + JSON.stringify(calls.lastOpenAI));

      if (raw.includes("OPENAI_DOWN")) {
        res.writeHead(500, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "internal error", type: "server_error" } }));
      }
      // The account-out-of-credits answer: fast, and no amount of waiting fixes it.
      if (raw.includes("OPENAI_NO_CREDITS")) {
        res.writeHead(429, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          type: "insufficient_quota", code: "insufficient_quota",
        } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        created: 1,
        data: [{ b64_json: TINY_PNG_B64 }],
        usage: { input_tokens: 2923, output_tokens: 1204, total_tokens: 4127 },
      }));
    }

    // ── Google Cloud Storage ───────────────────────────────────────────────
    // Enough of the JSON API for lib/gallery-store.js: single-shot multipart
    // upload, prefix listing, delete. The SDK reads STORAGE_EMULATOR_HOST from
    // the environment, so the shipped code needs no test-only escape hatch —
    // same arrangement as the two model SDKs.
    //
    // The client verifies the upload against the md5Hash we return, so the
    // response has to carry a real digest of what was actually received. A
    // stubbed hash makes save() throw "the uploaded data did not match".
    if (req.method === "POST" && url.includes("/upload/storage/v1/b/")) {
      // Refused loudly rather than half-handled. A resumable upload's opening
      // POST carries only the metadata, so accepting it would store a
      // zero-byte object and report success — which is precisely how a missing
      // `resumable: false` hid itself here once already.
      if (url.includes("uploadType=resumable")) {
        return jsonError(res, 400, "INVALID_ARGUMENT",
          "mock supports single-shot uploads only — pass resumable:false in save()");
      }
      const bucket = url.match(/\/b\/([^/]+)\/o/)?.[1] || "";
      const upQs = new URL("http://x" + url).searchParams;
      const name = decodeURIComponent(upQs.get("name") || "");
      // Preconditions, as GCS applies them: ifGenerationMatch=0 means "only if
      // absent" (the idempotency claim), any other number "only if unchanged".
      const want = upQs.get("ifGenerationMatch");
      if (want !== null) {
        const have = gcs.get(`${bucket}/${name}`);
        if (want === "0" ? !!have : !have || String(have.gen) !== want) {
          return jsonError(res, 412, "FAILED_PRECONDITION", "At least one of the pre-conditions you specified did not hold.");
        }
      }
      const raw = Buffer.concat(chunks);
      const boundary = (req.headers["content-type"] || "").match(/boundary=(?:"([^"]+)"|([^;]+))/);
      const mark = "--" + (boundary?.[1] || boundary?.[2] || "").trim();

      // Parts are [metadata JSON, payload]; the payload is the last one.
      let data = Buffer.alloc(0);
      let cacheControl = null;
      let custom = null;
      if (mark !== "--") {
        const parts = raw.toString("latin1").split(mark).filter((p) => p.includes("\r\n\r\n"));
        if (parts.length) {
          const last = parts[parts.length - 1];
          data = Buffer.from(last.slice(last.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, ""), "latin1");
        }
        if (parts.length > 1) {
          try {
            const meta = JSON.parse(parts[0].slice(parts[0].indexOf("\r\n\r\n") + 4).trim());
            cacheControl = meta?.cacheControl || null;
            custom = meta?.metadata && typeof meta.metadata === "object" ? meta.metadata : null;
          } catch { /* no readable metadata part */ }
        }
      }
      const stored = { data, at: new Date().toISOString(), gen: nextGen++, cacheControl, custom };
      gcs.set(`${bucket}/${name}`, stored);
      calls.gcsWrites += 1;
      calls.gcsWritesByBucket[bucket] = (calls.gcsWritesByBucket[bucket] || 0) + 1;
      calls.lastGcsName = name;
      console.log("[mock] gcs put " + name + " (" + data.length + "B)");
      const thumbOf = name.match(/^looks\/([^/]+)\/thumb\.webp$/)?.[1];
      if (thumbOf && tombstoneOnWrite.delete(thumbOf)) {
        gcs.set(`${bucket}/hidden/${thumbOf}`, {
          data: Buffer.from('{"reason":"planted by the mock mid-save"}'), at: new Date().toISOString(), gen: nextGen++,
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        ...objectMeta(bucket, name, stored),
        md5Hash: createHash("md5").update(data).digest("base64"),
        crc32c: (() => { const c = new CRC32C(); c.update(data); return c.toString(); })(),
      }));
    }
    // Listing. Note the emulator path shape: reads are /b/<bucket>/o, WITHOUT
    // the /storage/v1 prefix the uploads carry.
    // Like the real API it lists in NAME order, honours matchGlob ("*" stays
    // inside one path segment, "**" crosses them) and pages by maxResults /
    // pageToken — so a listing that forgets to paginate, or that leans on
    // insertion order, fails here as it would against GCS.
    if (req.method === "GET" && /\/b\/[^/]+\/o(\?|$)/.test(url)) {
      const bucket = url.match(/\/b\/([^/]+)\/o/)?.[1] || "";
      const qs = new URL("http://x" + url).searchParams;
      const prefix = qs.get("prefix") || "";
      const glob = qs.get("matchGlob") || "";
      const globRe = glob
        ? new RegExp("^" + glob.split("**").map((part) =>
            part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")
          ).join(".*") + "$")
        : null;
      const all = [...gcs.entries()]
        .map(([k, v]) => [k.slice(bucket.length + 1), v, k])
        .filter(([name, , k]) => k.startsWith(`${bucket}/`) && name.startsWith(prefix) && (!globRe || globRe.test(name)))
        .sort(([a], [z]) => (a < z ? -1 : a > z ? 1 : 0));
      const start = Number(qs.get("pageToken") || 0);
      const size = Number(qs.get("maxResults") || 1000);
      const page = all.slice(start, start + size);
      calls.listCalls += 1;
      if (glob) calls.lastGlob = glob;
      const items = page.map(([name, v]) => objectMeta(bucket, name, v));
      const body = { kind: "storage#objects", items };
      if (start + size < all.length) body.nextPageToken = String(start + size);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    // One object: its bytes with alt=media (download()), its metadata
    // otherwise (getMetadata(), exists()) — as the real JSON API does.
    if (req.method === "GET" && /\/b\/[^/]+\/o\/.+/.test(url)) {
      const bucket = url.match(/\/b\/([^/]+)\/o\//)?.[1] || "";
      const name = decodeURIComponent(url.split("/o/")[1].split("?")[0]);
      const hit = gcs.get(`${bucket}/${name}`);
      if (!hit) return jsonError(res, 404, "NOT_FOUND", "No such object");
      if (new URL("http://x" + url).searchParams.get("alt") === "media") {
        calls.mediaReads[`${bucket}/${name}`] = (calls.mediaReads[`${bucket}/${name}`] || 0) + 1;
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(hit.data);
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(objectMeta(bucket, name, hit)));
    }
    if (req.method === "DELETE" && url.includes("/o/")) {
      const bucket = url.match(/\/b\/([^/]+)\/o\//)?.[1] || "";
      const name = decodeURIComponent(url.split("/o/")[1].split("?")[0]);
      gcs.delete(`${bucket}/${name}`);
      res.writeHead(204);
      return res.end();
    }

    res.writeHead(404);
    res.end("not found");
}

server.listen(PORT, "127.0.0.1", () => console.log("[mock] listening on " + PORT));

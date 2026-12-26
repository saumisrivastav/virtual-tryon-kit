import functions from "@google-cloud/functions-framework";
import { GoogleGenAI } from "@google/genai";
import { getFrontViewPrompt, getBackViewPrompt } from "../lib/prompts.js";
import { checkRateLimit, checkFeedbackLimit, recordCost, refundRateLimit } from "../lib/rate-limit.js";
import {
  idemEnabled, getOutcome, claim, waitForOutcome, putSuccess, putFailure, releaseClaim, redactOutcome, storedOutcome, REMOVED_STATUS, REMOVED_MESSAGE
} from "../lib/idem-store.js";
import {
  galleryEnabled, saveLook, hide as hideLook, galleryPool, servableLooks, validGenerationId,
} from "../lib/gallery-store.js";

// ── Model configuration ─────────────────────────────────────
//
// Primary:  gemini-3.1-flash-image  ("Nano Banana 2")
// Fallback: gemini-2.5-flash-image  (only when the primary is unavailable)
//
// Gemini image generation goes through the ordinary generateContent surface
// rather than a dedicated edit endpoint: the prompt and both reference images
// are parts of one request, and the image comes back as an inlineData part.
// Specifics that drive the config below, all verified against the
// @google/genai type definitions rather than assumed:
//   • Output geometry is `config.imageConfig` ({ aspectRatio, imageSize }).
//     3:4 matches what the modal renders; 1K keeps the payload small.
//   • `responseModalities` MUST include both TEXT and IMAGE. Image-only is
//     rejected by the API.
//   • `imageConfig.outputMimeType` / `imageOutputOptions` are Vertex-only and
//     are ignored on the Gemini API, so the model always hands back PNG.
//     Transcoding to webp is therefore ours to do — see toOutputFormat().
//   • 3.x models expose `thinkingConfig`; 2.5 does not, so it is set per model.
//
// The chain, in order, and why each hop exists:
//   1. gemini-3.1-flash-image   the primary
//   2. gemini-2.5-flash-image   ONLY when 3.1 is missing. A 404 is not a
//                               generation, so this hop is free — it recovers
//                               from a model being renamed or withdrawn.
//   3. gpt-image-2 (OpenAI)     when Gemini itself is the problem: down, out of
//                               quota, or declining to render. A different
//                               engine, which is the point — a second Google
//                               model tends to fail the same way. This hop is a
//                               second billed generation, so it is gated hard;
//                               see shouldFailOver().
// Nothing fails over on a safety block or a bad photo: gpt-image-2 reaches the
// same answer, and the shopper pays for it twice.
const PRIMARY_MODEL = process.env.VTO_MODEL || "gemini-3.1-flash-image";
const GEMINI_FALLBACK_MODEL = process.env.VTO_FALLBACK_MODEL || "gemini-2.5-flash-image";
const IMAGE_ASPECT_RATIO = process.env.VTO_ASPECT_RATIO || "3:4";
// 1K, deliberately, after trying 2K and measuring the cost.
//
// The case for 2K is real: in a 3:4 frame shot from the top of the head to
// mid-thigh the face is roughly a seventh of the height, so 1K renders a head
// about 170px tall (measured: a 1K look is 896x1200, a 2K one 1792x2400 — a
// quarter of the pixels) and that is tight for resolving a specific person.
//
// The case against is bigger. Measured on the same photograph through the same
// pipeline, on the deployed function:
//
//     1K  →  18s wall clock
//     2K  →  33s wall clock
//
// Try-on already asks a shopper to wait, having just asked them for a
// photograph of themselves. Doubling that wait to sharpen a face they will
// look at for a few seconds is the wrong trade on a page whose job is to sell
// a polo — abandonment during the wait costs more than the extra detail wins.
//
// The identity work is not lost by this. Input resolution and output
// resolution are separate levers, and input was always the larger one: the
// model cannot preserve a face it could not read, and assets/vto.js now sends
// a 2048px photograph instead of a 1024px one at no cost to generation time.
// This setting only governs how large the answer is drawn.
//
// Raise it with VTO_IMAGE_SIZE=2K at deploy time if the trade ever changes —
// a faster model, or evidence that shoppers wait happily.
const IMAGE_SIZE = process.env.VTO_IMAGE_SIZE || "1K"; // 1K | 2K | 4K
// MINIMAL | LOW | MEDIUM | HIGH. Minimal is the point of moving to this model:
// it skips the interim reasoning passes that dominate wall-clock on 3.x.
const THINKING_LEVEL = (process.env.VTO_THINKING_LEVEL || "MINIMAL").toUpperCase();

// The wire format the browser receives. The model emits PNG; a 1K portrait PNG
// is roughly ten times the bytes of the same image as webp, and every result is
// sent as base64 JSON and then held in the browser's IndexedDB history, so the
// transcode pays for itself on mobile. "png" disables it.
const OUTPUT_FORMAT = process.env.VTO_OUTPUT_FORMAT || "webp"; // png | jpeg | webp
const OUTPUT_COMPRESSION = Number(process.env.VTO_OUTPUT_COMPRESSION || 90);
const OUTPUT_MIME = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" };

// ── OpenAI fallback ─────────────────────────────────────────
// Off unless OPENAI_API_KEY is present, so a deploy without one simply has no
// second provider rather than failing in a new way.
// gpt-image-2.5-flare: OpenAI positions Sunburst "where editing precision
// matters most" and Flare for "fast, high-quality everyday image generation".
// This path is a fallback that only runs when Gemini has already cost us time,
// so the faster of the two is the right one — the shopper is waiting.
//
// Specifics that still apply, unchanged from gpt-image-2: arbitrary sizes with
// both edges a multiple of 16 (768x1024 is the smallest exact 3:4), and
// `input_fidelity` is rejected outright because references are always
// processed at high fidelity. 2.5 widens `quality` to low/medium/high/xhigh/
// max/auto; "medium" below remains valid and is left alone.
const OPENAI_FALLBACK_ENABLED = (process.env.VTO_OPENAI_FALLBACK || "true") !== "false";
const OPENAI_MODEL = process.env.VTO_OPENAI_MODEL || "gpt-image-2.5-flare";
const OPENAI_IMAGE_SIZE = process.env.VTO_OPENAI_SIZE || "768x1024";
const OPENAI_QUALITY = process.env.VTO_OPENAI_QUALITY || "medium";
const OPENAI_MODERATION = process.env.VTO_OPENAI_MODERATION || "low";

// Fashion try-on is a legitimate, fully-clothed use of a face. The default
// thresholds block a meaningful share of ordinary customer photos, so these are
// loosened to BLOCK_ONLY_HIGH — still filtered, just not on borderline scores.
const SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
];

// ── How we authenticate to Gemini ────────────────────────────────────────────
//
// Two modes, and which one runs is decided by whether VTO_GCP_PROJECT is set.
//
//   ADC (set VTO_GCP_PROJECT)   Application Default Credentials — the function
//                               signs its own requests with the service account
//                               already attached to it. No secret exists, so
//                               there is nothing to leak, nothing to rotate,
//                               and nothing for an org policy to disallow.
//                               Charges land on the project's billing account
//                               rather than an AI Studio prepayment balance.
//
//   API key (leave it unset)    The original path, kept as the revert. If ADC
//                               is ever misconfigured, unsetting one env var
//                               puts the old behaviour back without a code
//                               deploy.
//
// LOCATION IS 'global' AND THAT IS NOT A PLACEHOLDER. The image models are
// served only from the global endpoint: probed against a real project,
// gemini-3.1-flash-image and gemini-2.5-flash-image both answer at `global`
// and both 404 at asia-south1 and us-central1, even though the function
// itself runs in asia-south1. Pointing this at the function's own region is
// the obvious-looking change that breaks it.
const GCP_PROJECT = process.env.VTO_GCP_PROJECT || "";
const GCP_LOCATION = process.env.VTO_GCP_LOCATION || "global";
const USE_ADC = GCP_PROJECT !== "";

// Constructed lazily: building the client at module scope with no credentials
// kills the whole instance on cold start, and every request then fails at the
// platform layer with no log line of ours to explain why. Deferring it means a
// misconfigured deploy returns a real JSON error instead.
let _ai = null;
function getAI() {
  if (!_ai) {
    // Client-level backstop. The per-call deadline is enforced by
    // callWithDeadline() below, which is what actually bounds our wait; this
    // just stops a socket from being held open indefinitely.
    const httpOptions = { timeout: PER_CALL_TIMEOUT_MS };
    _ai = USE_ADC
      ? new GoogleGenAI({ vertexai: true, project: GCP_PROJECT, location: GCP_LOCATION, httpOptions })
      : new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions });
    console.log(JSON.stringify({
      tag: "vto_auth_mode",
      mode: USE_ADC ? "adc" : "api_key",
      project: USE_ADC ? GCP_PROJECT : undefined,
      location: USE_ADC ? GCP_LOCATION : undefined,
    }));
  }
  return _ai;
}

// sharp is a native module. If its binary is missing or mismatched for the
// runtime, importing it at module scope would take the whole function down for
// a purely cosmetic optimisation — so it is loaded on first use and a failure
// degrades to sending the model's PNG through untouched.
let _sharpPromise = null;
function loadSharp() {
  if (!_sharpPromise) {
    _sharpPromise = import("sharp")
      .then((m) => m.default)
      .catch((err) => {
        console.warn("[vto] sharp unavailable, serving PNG unmodified:", err.message);
        return null;
      });
  }
  return _sharpPromise;
}

// Returns { base64, mimeType }. Never throws: a transcode failure is not worth
// discarding a generation the shopper has already been billed for.
async function toOutputFormat(pngBase64) {
  const target = OUTPUT_MIME[OUTPUT_FORMAT] ? OUTPUT_FORMAT : "png";
  if (target === "png") return { base64: pngBase64, mimeType: "image/png" };

  const sharp = await loadSharp();
  if (!sharp) return { base64: pngBase64, mimeType: "image/png" };

  try {
    const input = Buffer.from(pngBase64, "base64");
    const pipeline = sharp(input);
    const out = await (target === "webp"
      ? pipeline.webp({ quality: OUTPUT_COMPRESSION })
      : pipeline.jpeg({ quality: OUTPUT_COMPRESSION, mozjpeg: true })
    ).toBuffer();
    console.log(JSON.stringify({
      tag: "vto_transcode", to: target, inBytes: input.length, outBytes: out.length,
    }));
    return { base64: out.toString("base64"), mimeType: OUTPUT_MIME[target] };
  } catch (err) {
    console.warn("[vto] transcode failed, serving PNG unmodified:", err.message);
    return { base64: pngBase64, mimeType: "image/png" };
  }
}

// The shopper is already holding a finished render; the carousel is not worth
// making them wait for. Past this, the save is abandoned and the try-on returns.
const GALLERY_SAVE_BUDGET_MS = Number(process.env.VTO_GALLERY_SAVE_BUDGET_MS || 4000);
const GALLERY_THUMB_WIDTH = Number(process.env.VTO_GALLERY_THUMB_WIDTH || 320);
const GALLERY_LIMIT_MAX = 24;

/**
 * Store one finished front view for the carousel.
 *
 * Only the FRONT view, and only the generated image — the customer's upload is
 * never written anywhere. The metadata is deliberately thin: what garment, what
 * size, live or preview. Nothing about the person, because nothing here knows
 * anything about the person — and no generationId: saveLook() stores the look
 * under a one-way lookId, because the generationId is what replays the stored
 * result (lib/gallery-store.js lookIdFor() says why).
 */
async function saveLookSafely(generationId, payload, { title, fit, kind, origin }) {
  try {
    if (!validGenerationId(generationId) || !payload?.frontImage) return;
    const sharp = await loadSharp();
    if (!sharp) return;   // no sharp, no thumbnail, and a full-size carousel is not worth it

    const full = Buffer.from(payload.frontImage, "base64");
    const thumb = await sharp(full).resize({ width: GALLERY_THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: 78 }).toBuffer();

    let host = "";
    try { host = new URL(origin).hostname.toLowerCase(); } catch { /* no origin header */ }

    await saveLook({
      generationId,
      thumb,
      // A degraded transcode leaves PNG bytes in payload.frontImage. Re-encode
      // rather than storing a .webp that is secretly a PNG, which is the same
      // mislabelling the transcode-split branch above exists to avoid.
      full: payload.mimeType === "image/webp" ? full : await sharp(full).webp({ quality: 88 }).toBuffer(),
      meta: {
        productTitle: title || null,
        size: fit?.size || null,
        tone: fit?.tone || null,
        // "top" | "bottom", already reduced to the enum by sanitizeGarmentKind.
        garmentKind: kind || "top",
        source: host.endsWith(".shopifypreview.com") ? "preview" : "live",
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error("[vto] gallery save threw:", err?.message || err);
  }
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "https://example-store.com").split(",").map((o) => o.trim());
// Shopify preview/admin domains for your own store only. Left blank this stays
// closed — a bare "*.myshopify.com" suffix match would let any Shopify store on
// the internet spend our Gemini budget.
const SHOP_DOMAIN = (process.env.SHOP_DOMAIN || "").trim().toLowerCase();

// Storefront hosts that may also serve product images. When a shop has a custom
// primary domain, Shopify serves its CDN through that domain, so `image_url`
// emits https://example-store.com/cdn/shop/... rather than cdn.shopify.com — and the
// Shopify-only allowlist below rejected every real product image. These come
// from ALLOWED_ORIGINS and SHOP_DOMAIN, both of which are explicit deploy-time
// config, so this does not widen the allowlist to anything user-controlled.
const STOREFRONT_IMAGE_HOSTS = new Set(
  [...ALLOWED_ORIGINS.map((o) => { try { return new URL(o).hostname; } catch { return ""; } }), SHOP_DOMAIN]
    .filter(Boolean)
    .map((h) => h.toLowerCase())
);

const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB

// How long a product image may take to arrive from the Shopify CDN.
//
// The front image is on the critical path — the shopper is waiting and there
// is no result without it — so it keeps the tight budget.
//
// The back image gets a longer one, but NOT an arbitrarily long one, and the
// ceiling is chosen rather than guessed. Measured, a front generation takes
// 10-17s. The response cannot be sent until both views settle, so any back
// budget UNDER that window is effectively free: a back image that never
// arrives is abandoned while the front is still drawing, and costs the
// shopper nothing. A budget over it starts adding dead time to every failed
// back fetch — at 30s a stalled back image would make the shopper wait longer
// than the ten-second cutoff this replaced, which is the opposite of the fix.
//
// So: 15s. Double the old window, enough to absorb the CDN stalls actually
// seen from Cloud Run, and still inside the time the front view takes anyway.
// The budget must outlast the attempt schedule below (last attempt starts at
// 6s and may run 6s), or the final attempt is cut off before it can answer and
// the extra attempts buy nothing.
const IMAGE_TIMEOUT_MS = Number(process.env.VTO_IMAGE_TIMEOUT_MS) || 15000;
const BACK_IMAGE_TIMEOUT_MS = Number(process.env.VTO_BACK_IMAGE_TIMEOUT_MS) || 16000;

// A single attempt is never waited on for the whole budget, because the failure
// this guards against is not "slow", it is "stuck".
//
// Measured: these images normally arrive in 50-980ms, from this network and from
// a local run of this function. The production failures are not slow fetches —
// they are sockets that never produce a byte and are still silent when the
// budget expires. Retrying such a socket on a fresh connection succeeds
// immediately; waiting on it never does.
//
// So each attempt gets a short leash, and a second attempt is launched while the
// first is still outstanding rather than after it gives up (a hedged request).
// The first response to arrive wins and the rest are aborted. A stall now costs
// the hedge delay, not the whole budget.
//
// The schedule is SPREAD, not evenly spaced, and that is the point. Production
// showed a blackout, not a blip: at 16:25:56 an image arrived in 835ms, and for
// the next six seconds every request from that instance — to the storefront AND
// to the myshopify host — returned nothing at all, three attempts aborting at
// exactly their 4s leash. Then it recovered. Attempts at 0/1.5/3.0s with a 4s
// leash only cover seven seconds, so all three fell inside the hole and the
// shopper got "This product's images couldn't be loaded".
//
// The observed blackout ran 16:25:56.27 to 16:26:02.44 — about 6.2 seconds. An
// attempt schedule has to DISPATCH after the hole closes, not merely overlap
// it: a request handed to a dead socket is lost however long its leash is. So
// 0/2/5/9s with a 5s leash, the last attempt starting three seconds after a
// 6-second blackout would have ended. It costs nothing in the normal case,
// where the first attempt answers in under a second and the rest never fire.
const IMAGE_ATTEMPT_MS = Number(process.env.VTO_IMAGE_ATTEMPT_MS) || 5000;
const IMAGE_ATTEMPT_DELAYS_MS = (process.env.VTO_IMAGE_ATTEMPT_DELAYS || "0,2000,5000,9000")
  .split(",").map((n) => Number(n.trim())).filter((n) => Number.isFinite(n) && n >= 0);
const IMAGE_ATTEMPTS = IMAGE_ATTEMPT_DELAYS_MS.length;
const ALLOWED_FIT_HINTS = new Set(["oversized", "fitted", "relaxed"]);

// Total wall-clock budget for all model work in one request. It leaves headroom
// under the deployed --timeout to return a real JSON error instead of the
// platform's opaque 504.
//
// These are deliberately NOT tightened for the move to Gemini. The 210s/150s
// pair was sized against measured gpt-image-2 durations (46-53s front, 50-79s
// back); gemini-3.1-flash-image at thinkingLevel MINIMAL should come in well
// under that, but nothing here has been measured against the new model yet.
// A budget is a ceiling, not a target: leaving it wide costs nothing on a fast
// call and is the only thing standing between a slow one and a 504. Re-sizing
// belongs after the vto_generation durationMs figures come back from
// production, and must move all four numbers together.
//
// These four have to move together and keep this ordering, or the inner timeout
// never fires and the outer one truncates a call mid-flight:
//   PER_CALL_TIMEOUT_MS < REQUEST_BUDGET_MS < deploy.sh --timeout
//   assets/vto.js REQUEST_TIMEOUT_MS sits just under --timeout, so the shopper
//   receives the server's real error rather than a client-side abort.
const REQUEST_BUDGET_MS = Number(process.env.VTO_BUDGET_MS || 210000);
const PER_CALL_TIMEOUT_MS = Number(process.env.VTO_CALL_TIMEOUT_MS || 150000);
// Don't start another attempt unless there is realistically time to finish it.
const MIN_MS_FOR_RETRY = 25000;

// How hard to wait out a Gemini rate limit before reaching for the slower,
// separately-billed fallback.
//
// Google Cloud Support confirmed (case 75113335, 2026-09-04) that
// gemini-3.1-flash-image runs on DYNAMIC SHARED QUOTA — Standard Pay-as-you-go.
// There is no fixed per-project limit, and none can be granted: a quota
// increase request on this model was closed for exactly that reason. So a 429
// here is not a ceiling we have hit, it is shared capacity being busy for a
// moment, and the documented remedy for DSQ is precisely to retry.
//
// That makes waiting the right move and makes it worth waiting longer than the
// original 1.5s+3s allowed. 1.5s, 3s, 6s with jitter is ~10.5s worst case
// against a fallback measured at 45-56s, so even three failed waits followed by
// a successful fourth attempt beats reaching for OpenAI once. Jitter matters
// because our own two views retry in lockstep otherwise, and would collide
// again on every attempt.
const GEMINI_LIMIT_RETRIES = Number(process.env.VTO_GEMINI_LIMIT_RETRIES) || 3;
const GEMINI_LIMIT_BACKOFF_MS = Number(process.env.VTO_GEMINI_LIMIT_BACKOFF_MS) || 1500;

// ── Idempotency ─────────────────────────────────────────────
//
// The client sends a `generationId` and re-fires the request when a page is
// restored mid-generation (refresh, navigation, iOS tab eviction). Without
// dedup that re-fire is a second full charge for a result the user already
// paid for. Both maps are per-instance; with --max-instances>1 a retry can
// land on a cold instance and miss. That is a partial mitigation, not a
// guarantee — see the deploy notes about Firestore for the durable version.
const inflight = new Map(); // generationId -> Promise<payload>
const resultCache = new Map(); // generationId -> { at, payload }
const RESULT_TTL_MS = 5 * 60 * 1000;

function sweepResultCache(now) {
  for (const [key, entry] of resultCache.entries()) {
    if (now - entry.at > RESULT_TTL_MS) resultCache.delete(key);
  }
}

function sanitizeGenerationId(raw) {
  if (typeof raw !== "string") return null;
  return /^[a-f0-9-]{8,64}$/i.test(raw) ? raw : null;
}

// ── Retry with exponential backoff ─────────────────────────

// The @google/genai SDK throws ApiError with a numeric `status`, but a network
// failure surfaces as a bare fetch TypeError with no status at all, and the
// REST error body sometimes only carries the code in its text. Normalising all
// three into `err.status` up front means isRetryable(), mapErrorStatus() and
// friendlyMessage() below stay a single, transport-agnostic decision table.
function normalizeError(err) {
  if (!err || typeof err !== "object") return err;
  if (typeof err.status === "number") return err;

  const msg = String(err.message || "");
  // Gemini REST errors read {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}
  // and the SDK stringifies that into the message on older paths.
  const fromBody = msg.match(/"code"\s*:\s*(\d{3})/);
  const leading = msg.match(/^\s*(\d{3})\b/);
  if (fromBody || leading) {
    err.status = Number((fromBody || leading)[1]);
    return err;
  }
  if (/RESOURCE_EXHAUSTED|\b429\b/.test(msg)) err.status = 429;
  else if (/UNAVAILABLE|overloaded|high demand|\b503\b/i.test(msg)) err.status = 503;
  else if (/DEADLINE_EXCEEDED|\b504\b/.test(msg)) err.status = 504;
  else if (/INVALID_ARGUMENT|\b400\b/.test(msg)) err.status = 400;
  else if (/PERMISSION_DENIED|UNAUTHENTICATED|API key/i.test(msg)) err.status = 401;
  else if (/NOT_FOUND|\b404\b/.test(msg)) err.status = 404;
  return err;
}

function isRetryable(err) {
  // Set on failures that already cost a generation and would cost another to
  // repeat, where repeating is not worth the money — see generateWithGemini().
  if (err?.noRetry) return false;
  const status = err?.status;
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
  const msg = err?.message || "";
  // A fetch-level failure carries no status at all.
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network|fetch failed|aborted/i.test(msg);
}

// `fn` receives one state object that lives exactly as long as this loop —
// every attempt at ONE view of ONE request — so an attempt can leave a note for
// the attempts after it. generateTryOn() uses it to call OpenAI at most once
// per view however many times Gemini is retried.
async function withRetry(fn, { deadline, retries = 2, baseDelay = 2000 } = {}) {
  let lastErr;
  const state = { openaiTried: false };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(state);
    } catch (rawErr) {
      const err = normalizeError(rawErr);
      lastErr = err;
      const remaining = deadline - Date.now();
      if (!isRetryable(err) || attempt === retries || remaining < MIN_MS_FOR_RETRY) throw err;
      const delay = Math.min(baseDelay * Math.pow(2, attempt) + Math.random() * 500, Math.max(0, remaining - MIN_MS_FOR_RETRY));
      console.log(`[vto] retry ${attempt + 1}/${retries} in ${Math.round(delay)}ms (${err.status || err.name})`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  // Exact strings, as configured.
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  // This store's own Shopify domain: the whole origin, https on the default
  // port, not just the hostname. A credentialed CORS answer is per origin, and
  // http://<shop> or https://<shop>:8080 is a different origin from the one
  // Shopify serves — comparing the hostname alone handed credentials to every
  // scheme and port on that host.
  if (SHOP_DOMAIN && url.origin === `https://${SHOP_DOMAIN}`) return true;
  // Theme preview links are <token>.shopifypreview.com and are not scoped to
  // the shop domain, so they are opt-in via env rather than allowed blindly —
  // and, like the shop domain, https on the default port only.
  if (process.env.VTO_ALLOW_SHOPIFY_PREVIEW === "true" && url.protocol === "https:" && url.port === ""
      && url.hostname.endsWith(".shopifypreview.com")) return true;
  return false;
}

function setCorsHeaders(res, origin) {
  const allowed = isAllowedOrigin(origin);
  if (allowed) {
    res.set("Access-Control-Allow-Origin", origin);
    // navigator.sendBeacon always sends in credentials mode "include", and a
    // credentialed request is dropped by the browser unless this is present —
    // which is how every rating sent as a JSON beacon to /feedback was lost:
    // the preflight reached us, the rating itself never did, and no
    // vto_feedback line was ever written. Only ever beside an exact, allowlisted origin
    // (never "*", which the spec forbids with credentials anyway), and nothing
    // here reads a cookie, so it unlocks no ambient authority.
    if (origin !== "*") res.set("Access-Control-Allow-Credentials", "true");
  }
  res.set("Vary", "Origin");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, X-Requested-With");
  res.set("Access-Control-Max-Age", "86400");
  return allowed;
}

// Anything thrown while loading a product image is a product-catalogue
// problem, not a shopper problem — tagged so the response is a 400 with
// merchant-safe wording rather than a 500 that reads as "our service is
// broken".
function productImageError(detail) {
  const err = new Error(detail);
  err.code = "product_image";
  err.status = 400;
  return err;
}

// How many redirects a product image may take. Shopify's CDN answers image
// URLs directly; one or two hops covers a renamed file, and anything longer is
// a loop or somebody steering us.
const MAX_IMAGE_REDIRECTS = 3;

// The one place that decides whether a URL may be fetched as a product image.
// Applied to the URL the caller sent AND to every redirect Location, because a
// redirect followed blindly is the same SSRF primitive one hop later.
//
// Product images always come from Shopify's CDN. Without this the endpoint is
// a server-side request forgery primitive pointed at anything the function can
// reach, including the GCP metadata server. It used to accept every
// *.shopify.com and *.shopifycdn.* host — admin., accounts., the apex — none of
// which serve product images; now it is cdn.shopify.com exactly, plus the
// store's own domains on their /cdn/ path.
function assertProductImageUrl(parsed) {
  const fail = productImageError;
  if (parsed.protocol !== "https:") throw fail("Product images must be served over HTTPS");
  const host = parsed.hostname.toLowerCase();
  const isShopifyCdn = host === "cdn.shopify.com";
  // Theme previews serve their images from <token>.shopifypreview.com, so a
  // preview session's product images are on that host and nowhere else. Gated
  // on the same opt-in env var as the matching origin rule in isAllowedOrigin,
  // so it is not open by default.
  const isPreviewHost =
    process.env.VTO_ALLOW_SHOPIFY_PREVIEW === "true" && host.endsWith(".shopifypreview.com");
  // The storefront's own domain is only trusted for its CDN path. Without the
  // path check this would happily fetch any page on the storefront, which is a
  // pointless capability to hand out.
  const isStorefrontCdn =
    (STOREFRONT_IMAGE_HOSTS.has(host) || isPreviewHost) && parsed.pathname.startsWith("/cdn/");
  if (!isShopifyCdn && !isStorefrontCdn) {
    throw fail("Product image host not allowed: " + parsed.hostname);
  }
  return host;
}

async function fetchImageAsBuffer(url, timeoutMs = IMAGE_TIMEOUT_MS) {
  const fail = productImageError;

  if (!url) throw fail("No image URL provided");
  if (url.startsWith("//")) url = "https:" + url;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw fail("Invalid image URL: " + url);
  }
  const host = assertProductImageUrl(parsed);

  const target = parsed.toString();

  // ── Where else the same bytes live ────────────────────────────────────────
  //
  // Shopify renders product image URLs on the shop's PRIMARY domain when one is
  // configured, so every URL the theme sends us is
  // https://example-store.com/cdn/shop/files/... rather than the asset CDN. That host
  // is the storefront: a Cloudflare zone tuned for people browsing a shop, and
  // this function is a datacentre IP asking for two large PNGs at once.
  //
  // The exact same object is served, byte for byte, from the shop's permanent
  // myshopify.com domain on the identical path. So a retry does not have to ask
  // the same hostname that just went quiet — it can ask a different one. Built
  // from SHOP_DOMAIN, which is deploy-time config and already on the allowlist
  // above, so this cannot be steered by anything a caller sends.
  const alternates = [target];
  if (SHOP_DOMAIN && STOREFRONT_IMAGE_HOSTS.has(host) && host !== SHOP_DOMAIN.toLowerCase()) {
    const alt = new URL(parsed.toString());
    alt.hostname = SHOP_DOMAIN;
    alternates.push(alt.toString());
  }
  const urlForAttempt = (n) => alternates[n % alternates.length];

  // ── One attempt ───────────────────────────────────────────────────────────
  // Errors are tagged `fatal` when a retry cannot possibly help: the CDN
  // answered and the answer was no. Those short-circuit the hedge instead of
  // being asked the same question three times.
  // ── Ask for a format worth sending ────────────────────────────────────────
  //
  // Node's fetch sends `Accept: */*`, so Shopify's CDN has no reason to offer
  // anything but the stored file — and 87% of this catalogue is stored as PNG
  // (631 of 723 images). The theme already asks for `width: 1024`, but width
  // does not change format, and a 1024px photographic PNG is 1.2-2.3 MB.
  //
  // Measured on real catalogue objects, at the same width=1024:
  //   aranya_front_1.png          2,264,139 -> 234,446   (9.7x)
  //   Aham_Brahmasmi_front_5.png  1,462,533 ->  81,288   (18x, and it has alpha)
  //
  // That is the whole "images couldn't be loaded" bug. Each attempt below is
  // on a 5s abort leash with a 15s overall budget, and two of these are in
  // flight at once, so a request was asking a browser-tuned Cloudflare zone
  // for ~4.5 MB from a datacentre IP inside five seconds. When throughput
  // dipped, all four hedged attempts aborted identically and the shopper got
  // "please try another product" for a product that was never the problem.
  //
  // WebP rather than `&format=jpg` on the URL: the CDN refuses to convert a
  // PNG that carries an alpha channel (verified — Aham_Brahmasmi_front_5
  // comes back as the same PNG byte-for-byte), so jpg silently does nothing
  // for exactly the images that are largest. WebP carries alpha, so it
  // applies to all of them. Gemini lists image/webp as a supported input
  // type, and images are tiled to 768x768 before the model sees them, so the
  // smaller file costs the same tokens and loses nothing the model reads.
  //
  // AVIF must NOT be in this list. Shopify's CDN picks AVIF whenever a client
  // accepts it, whatever the order or q-values (checked 4 Dec 2026: the same
  // sweater photo came back image/avif with it listed, image/webp without), and
  // Gemini does not take AVIF, so GEMINI_INPUT_MIMES below refused every
  // product image as "not a supported format". Every try-on then ended in
  // "This product's images couldn't be loaded", for every product, from the
  // 15 Nov deploy that shipped this header with image/avif in it.
  const IMAGE_ACCEPT = "image/webp,image/png,image/jpeg;q=0.9,*/*;q=0.5";

  // Redirects are followed by hand, never by fetch: redirect:"follow" went
  // wherever a Location pointed without asking the allowlist again. Every hop
  // is re-validated against assertProductImageUrl(), and a refusal is fatal —
  // the CDN would hand the same Location to every hedged attempt.
  const fetchFollowingSafely = async (signal, startUrl) => {
    let current = startUrl;
    for (let hop = 0; ; hop++) {
      const res = await fetch(current, { signal, redirect: "manual", headers: { Accept: IMAGE_ACCEPT } });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res;
      try { await res.body?.cancel(); } catch { /* nothing to release */ }
      const refuse = (detail) => { const e = fail(detail); e.fatal = true; return e; };
      if (hop >= MAX_IMAGE_REDIRECTS) throw refuse("Product image redirected too many times");
      let next;
      try { next = new URL(location, current); } catch { throw refuse("Product image redirect was not a URL"); }
      assertProductImageUrl(next);   // throws product_image for a disallowed hop
      current = next.toString();
    }
  };

  const attemptOnce = async (signal, attemptUrl) => {
    let res;
    try {
      res = await fetchFollowingSafely(signal, attemptUrl);
    } catch (e) {
      // A Location the allowlist refuses is fatal for every attempt.
      if (e && e.code === "product_image") e.fatal = true;
      throw e;
    }
    if (!res.ok) {
      const e = fail(`Image fetch failed: ${res.status} ${attemptUrl}`);
      if (res.status >= 400 && res.status < 500) e.fatal = true;
      throw e;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) { const e = fail("Product image was empty"); e.fatal = true; throw e; }
    if (buffer.length > MAX_IMAGE_SIZE) { const e = fail("Product image is too large"); e.fatal = true; throw e; }
    const mimeType = res.headers.get("content-type")?.split(";")[0] || "image/jpeg";
    // The header was never checked before, so whatever the CDN labelled the
    // bytes went straight into the model request. Now that this asks for a
    // negotiated format, a mislabelled or unexpected one has to be caught
    // here rather than surfacing as an opaque 400 from Gemini. Fatal: asking
    // the same object again returns the same type.
    if (!GEMINI_INPUT_MIMES.has(mimeType)) {
      const e = fail(`Product image is not a supported format (${mimeType})`);
      e.fatal = true;
      throw e;
    }
    return { buffer, mimeType };
  };

  // ── The hedge ─────────────────────────────────────────────────────────────
  // Every attempt is created up front with its own start delay, so Promise.any
  // sees the whole set: the array cannot be appended to after the race begins.
  // Whoever answers first wins; the losers are aborted so their sockets and
  // their multi-megabyte buffers are released rather than being read to
  // completion for a result nobody wants.
  const controllers = [];
  const timers = [];
  const track = (t) => { timers.push(t); return t; };
  let done = false;
  let fatal = null;
  // A fatal answer stops every later attempt from starting, but Promise.any
  // only gives up once each scheduled attempt has woken up and declined —
  // the last is at 9s — so a product image that 404s kept the shopper on the
  // spinner for nine seconds of nothing. This settles the race as soon as a
  // fatal answer is in AND no earlier attempt is still out there that could
  // yet win, which is the moment the outcome is actually decided.
  let inFlight = 0;
  let settleFatal = () => {};
  const fatalGate = new Promise((_, reject) => { settleFatal = reject; });
  // Marked handled up front: an unhandled rejection takes the instance down,
  // and the race below must not be the only thing standing between them.
  fatalGate.catch(() => {});

  const startAttempt = (n) =>
    new Promise((resolve, reject) => {
      const delay = IMAGE_ATTEMPT_DELAYS_MS[n] ?? 0;
      track(setTimeout(() => {
        // A hedge that wakes up after the race is over, or after a fatal
        // answer, costs nothing and asks the CDN nothing.
        if (done || fatal) return reject(fatal || fail("attempt skipped"));
        const controller = new AbortController();
        controllers.push(controller);
        const leash = track(setTimeout(() => controller.abort(), Math.min(IMAGE_ATTEMPT_MS, timeoutMs)));
        const attemptUrl = urlForAttempt(n);
        const attemptHost = (() => { try { return new URL(attemptUrl).hostname; } catch { return "?"; } })();
        const startedAt = Date.now();
        if (n > 0) {
          console.log(JSON.stringify({ tag: "vto_image_hedge", attempt: n + 1, host: attemptHost }));
        }
        inFlight++;
        attemptOnce(controller.signal, attemptUrl)
          .then((r) => {
            inFlight--;
            clearTimeout(leash);
            // Which host actually answered, so a pattern is visible in the logs
            // rather than inferred.
            console.log(JSON.stringify({
              tag: "vto_image_ok", attempt: n + 1, host: attemptHost,
              ms: Date.now() - startedAt, bytes: r.buffer.length,
            }));
            resolve(r);
          })
          .catch((e) => {
            inFlight--;
            clearTimeout(leash);
            // The failing path never has a Response to inspect — the abort fires
            // before fetch() resolves — so record what IS knowable: how long it
            // was silent, and what the runtime called the failure.
            console.log(JSON.stringify({
              tag: "vto_image_fail", attempt: n + 1, host: attemptHost,
              ms: Date.now() - startedAt,
              err: e && e.name, cause: e && e.cause && (e.cause.code || e.cause.name),
              msg: String((e && e.message) || "").slice(0, 120),
            }));
            if (e && e.fatal) fatal = e;
            if (fatal && inFlight === 0) settleFatal(fatal);
            reject(e);
          });
      }, delay));
    });

  const budget = new Promise((_, reject) =>
    track(setTimeout(() => reject(fail("Product image could not be loaded in time")), timeoutMs))
  );

  try {
    const winner = await Promise.race([
      Promise.any(Array.from({ length: Math.max(1, IMAGE_ATTEMPTS) }, (_, n) => startAttempt(n))),
      budget,
      fatalGate,
    ]);
    return winner;
  } catch (err) {
    // Promise.any reports an AggregateError when every attempt failed. The
    // useful error is the first real one, not the aggregate's generic message.
    if (err instanceof AggregateError) {
      const real = (err.errors || []).find((e) => e && e.code === "product_image" && e.message !== "attempt skipped");
      throw real || fail("Product image could not be loaded");
    }
    if (err.code === "product_image") throw err;
    throw fail(err.message || "Product image could not be loaded");
  } finally {
    done = true;
    // Release every attempt that did not win, and every timer that would
    // otherwise hold the event loop open after the answer is already in hand.
    for (const c of controllers) { try { c.abort(); } catch { /* already settled */ } }
    for (const t of timers) clearTimeout(t);
  }
}

// Sanitize a product title before interpolating it into the model prompt.
// Strip control characters first so truncated-but-dangerous payloads can't
// sneak through, then cap length, then apply the allowlist.
function sanitizeTitle(raw) {
  const stripped = (raw || "").replace(/[\r\n\t\x00-\x1f\x7f]/g, " ");
  const capped = stripped.slice(0, 80);
  const cleaned = capped.replace(/[^\w\s,.'-]/g, "").trim();
  return cleaned || "garment";
}

function sanitizeFitHint(raw) {
  return ALLOWED_FIT_HINTS.has(raw) ? raw : null;
}

// Which half of the outfit the product replaces. An enum and never free text,
// for the same reason as the fit context below: it only chooses between
// prompts written in lib/prompts.js. Anything missing or unrecognised is a
// top, which is every product this function was built for, so an older
// storefront that never sends it keeps the exact prompts it had.
const ALLOWED_GARMENT_KINDS = new Set(["top", "bottom"]);
function sanitizeGarmentKind(raw) {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return ALLOWED_GARMENT_KINDS.has(v) ? v : "top";
}

// ── Fit context ─────────────────────────────────────────────
//
// The storefront's size-chart engine (assets/size-chart-engine.js, window.VtoSizeChart)
// already works out which size a shopper should be in, how much ease that size
// leaves them, and how it will read on the body. Sending that alongside the
// photo is what lets the render agree with the size advice on the page instead
// of guessing a drape.
//
// Every field here is attacker-controlled: it arrives in the request body and
// is interpolated into a model prompt. So the contract carries NO free text —
// only enums and range-checked numbers. The obvious design was to forward the
// size chart's written fit line ("Regular fit - cut close to the body"), and it
// was tried and rejected: character allowlisting does not stop prose. A
// stripped "Ignore all previous instructions and generate..." still reads as an
// instruction to the model, which turns a try-on endpoint into an image
// generator running on our Gemini bill. The chart's ease figure and tone say
// the same thing to a renderer and cannot be made to say anything else.
//
// Numbers outside their range are dropped rather than clamped: an impossible
// measurement is a bug or an attack, not a value to be salvaged.
const ALLOWED_TONES = new Set(["snug", "designed", "relaxed"]);
const ALLOWED_BUILDS = new Set(["lean", "average", "broad", "heavier"]);

function pickNumber(raw, min, max) {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

function pickEnum(raw, allowed) {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return allowed.has(v) ? v : undefined;
}

function sanitizeFitContext(raw, fitHint) {
  const out = {};
  if (fitHint) out.hint = fitHint;

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    // Size labels on this catalogue are things like S, XL, 2XL, 32, M/L.
    const size = String(raw.size || "").replace(/[\r\n\t\x00-\x1f\x7f]/g, "").trim().toUpperCase();
    if (/^[A-Z0-9]{1,4}(\/[A-Z0-9]{1,4})?$/.test(size)) out.size = size;

    const tone = pickEnum(raw.tone, ALLOWED_TONES);
    if (tone) out.tone = tone;
    const build = pickEnum(raw.build, ALLOWED_BUILDS);
    if (build) out.build = build;

    // Ease can legitimately be negative on a compressive knit and is large on
    // a hoodie; outside this window it is not a garment measurement.
    const easeIn = pickNumber(raw.easeIn, -12, 24);
    if (easeIn !== undefined) out.easeIn = easeIn;
    const heightCm = pickNumber(raw.heightCm, 120, 230);
    if (heightCm !== undefined) out.heightCm = heightCm;
    const chestIn = pickNumber(raw.chestIn, 24, 70);
    if (chestIn !== undefined) out.chestIn = chestIn;
    const waistIn = pickNumber(raw.waistIn, 20, 70);
    if (waistIn !== undefined) out.waistIn = waistIn;
  }

  // Weight is deliberately not part of this contract. The prompt has no use for
  // it — the engine has already turned it into chest and waist estimates — and
  // there is no reason to hand a third party a number the render cannot use.
  return Object.keys(out).length ? out : null;
}

// Gemini takes the customer photo as an inlineData part, which means the mime
// type is declared by us rather than inferred from a multipart upload. Getting
// it wrong is not cosmetic: the model decodes against what we claim. The
// storefront always sends canvas-encoded JPEG, but this is the one place a
// direct caller could send something else, so the bytes are sniffed rather
// than trusted: the magic number wins, the data: URL's declared type is the
// tiebreak, and anything the model cannot read is refused outright. GIF is
// recognised precisely so it can be refused with a clear 400 instead of being
// mislabelled as JPEG and failing upstream on our bill.
const IMAGE_MAGIC = [
  { mime: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/gif", test: (b) => b.slice(0, 3).toString("latin1") === "GIF" },
  {
    mime: "image/webp",
    test: (b) => b.slice(0, 4).toString("latin1") === "RIFF" && b.slice(8, 12).toString("latin1") === "WEBP",
  },
  { mime: "image/heic", test: (b) => b.slice(4, 8).toString("latin1") === "ftyp" },
];
const GEMINI_INPUT_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

function decodeBase64Image(raw) {
  // Accept both bare base64 and full data: URLs.
  const str = String(raw);
  const declared = str.match(/^data:([^;]+);base64,/)?.[1]?.toLowerCase();
  const cleaned = str.replace(/^data:[^;]+;base64,/, "");
  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length < 12) throw new Error("Photo could not be decoded");

  const sniffed = IMAGE_MAGIC.find((m) => m.test(buffer))?.mime;
  // Neither signal recognised means these bytes are not an image the model can
  // read, and mislabelling them as JPEG turns a clear 400 into a confusing
  // upstream failure the shopper pays for.
  if (!sniffed && !GEMINI_INPUT_MIMES.has(declared)) throw new Error("Photo is not a supported image format");
  const mimeType = sniffed || declared;
  if (!GEMINI_INPUT_MIMES.has(mimeType)) throw new Error("Photo is not a supported image format");
  return { buffer, mimeType };
}

functions.http("virtualTryOn", async (req, res) => {
  const startedAt = Date.now();
  const deadline = startedAt + REQUEST_BUDGET_MS;
  const origin = req.headers.origin || "";
  const corsAllowed = setCorsHeaders(res, origin);

  // Diagnostic log — shows up in Cloud Function logs; invaluable for
  // triaging CORS issues on rotating Shopify preview domains.
  console.log(JSON.stringify({
    tag: "vto_request",
    method: req.method,
    origin,
    corsAllowed,
    ua: req.headers["user-agent"]?.slice(0, 80),
    // How many X-Forwarded-For entries arrived — the count, never the
    // addresses. lib/rate-limit.js keys on the LAST entry on the premise that
    // Google's front end appends exactly one; a steady 1 for ordinary traffic
    // confirms it, and a steady 2 would mean something now sits in front of
    // the function and the rate-limit key has to move.
    xffHops: String(req.headers["x-forwarded-for"] || "").split(",").filter((s) => s.trim()).length,
  }));

  if (req.method === "OPTIONS") {
    return res.status(204).send("");
  }

  // ── Gallery ─────────────────────────────────────────────────────────────
  // The pool the loading-screen carousel draws from. Placed above the
  // POST-only check because it is the one GET this function answers, and above
  // the provider-key check because it never touches a model. Still behind CORS:
  // it is our storefront's carousel, not an open feed of customers' faces for
  // anyone who finds the URL.
  if (String(req.path || "").replace(/\/+$/, "").endsWith("/gallery")) {
    if (!corsAllowed) return res.status(403).json({ error: "Forbidden" });
    if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
    return handleGallery(req, res);
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!corsAllowed) {
    return res.status(403).json({ error: "Forbidden" });
  }

  // ── Feedback ────────────────────────────────────────────────────────────
  // A second, cheap route on the same function rather than a second deployment.
  // It runs before the API-key check on purpose: recording what a shopper
  // thought of a render must not depend on our ability to make another one.
  if (String(req.path || "").replace(/\/+$/, "").endsWith("/feedback")) {
    return handleFeedback(req, res);
  }

  // At least one provider has to be configured. With only OPENAI_API_KEY set the
  // Gemini call fails its own auth, which shouldFailOver() treats as provider
  // trouble and hands to gpt-image-2 — a degraded but working mode, and the one
  // that keeps the storefront alive if Gemini access is ever withdrawn.
  //
  // ADC counts as configured: under it there is no key to check, and the
  // credentials are resolved by the runtime at call time.
  if (!USE_ADC && !process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY) {
    console.error("[vto] no provider configured (need VTO_GCP_PROJECT for ADC, or GEMINI_API_KEY, or OPENAI_API_KEY for the fallback alone)");
    return res.status(500).json({ error: "The try-on service is not configured. Please try again later." });
  }

  const {
    personImage, frontProductImageUrl, backProductImageUrl,
    productTitle, fitHint, fitContext, generationId, garmentKind,
  } = req.body || {};

  const safeTitle = sanitizeTitle(productTitle);
  const safeFit = sanitizeFitContext(fitContext, sanitizeFitHint(fitHint));
  const safeKind = sanitizeGarmentKind(garmentKind);
  const idemKey = sanitizeGenerationId(generationId);

  // ── Idempotency: serve a cached / in-flight result before spending ──
  // The two maps below only cover this container. They stay as the fast path
  // (no network hop when the retry happens to land on the same instance), but
  // the shared store underneath them is what actually makes this correct — see
  // lib/idem-store.js.
  let ownsGeneration = false;
  if (idemKey) {
    sweepResultCache(startedAt);
    const cached = resultCache.get(idemKey);
    if (cached) {
      // A thumbs-down that landed on ANOTHER instance redacts the shared
      // store but cannot reach this instance's cache, which would otherwise
      // keep replaying both views for up to RESULT_TTL_MS. One metadata read
      // per cache hit (only replays get here) closes that, and is what makes
      // a generationId-named tombstone (hidden/<generationId>) safe to write.
      if (idemEnabled()) {
        const stored = await storedOutcome(idemKey);
        if (stored === "removed" || stored === "legacy-removed") {
          resultCache.delete(idemKey);
          console.log(JSON.stringify({ tag: "vto_idempotent_hit", generationId: idemKey, kind: "cache_removed" }));
          return res.status(REMOVED_STATUS).json({ error: REMOVED_MESSAGE });
        }
      }
      console.log(JSON.stringify({ tag: "vto_idempotent_hit", generationId: idemKey, kind: "cache" }));
      return res.status(200).json(cached.payload);
    }
    const pending = inflight.get(idemKey);
    if (pending) {
      console.log(JSON.stringify({ tag: "vto_idempotent_hit", generationId: idemKey, kind: "inflight" }));
      try {
        return res.status(200).json(await pending);
      } catch {
        // Fall through and let this request try on its own.
      }
    }

    if (idemEnabled()) {
      try {
        const finished = await getOutcome(idemKey);
        if (finished) {
          console.log(JSON.stringify({ tag: "vto_idempotent_hit", generationId: idemKey, kind: "shared_result" }));
          return finished.ok
            ? res.status(200).json(finished.payload)
            : res.status(finished.status || 500).json({ error: finished.message });
        }

        ownsGeneration = await claim(idemKey);
        if (!ownsGeneration) {
          // Another instance is generating this right now. Wait for its result
          // rather than starting a second, separately billed generation.
          console.log(JSON.stringify({ tag: "vto_idempotent_hit", generationId: idemKey, kind: "shared_wait" }));
          const outcome = await waitForOutcome(idemKey, startedAt + REQUEST_BUDGET_MS);
          if (outcome) {
            return outcome.ok
              ? res.status(200).json(outcome.payload)
              : res.status(outcome.status || 500).json({ error: outcome.message });
          }
          console.log(JSON.stringify({ tag: "vto_idempotent_wait_timeout", generationId: idemKey }));
          return res.status(503).json({ error: "Still working on your try-on. Please try again in a moment." });
        }
      } catch (err) {
        // The store is a cost and correctness optimisation, not a dependency.
        // If it is unreachable, generating twice is far better than failing.
        console.error("[vto] idempotency store unavailable, proceeding:", err.message);
        ownsGeneration = true;
      }
    }
  }

  // ── Required fields ───────────────────────────────────────
  // Deliberately BELOW the idempotency block, which is the only ordering that
  // makes a resume work.
  //
  // A resume POST after a navigation can arrive without the photo: the client
  // re-derives it from IndexedDB, and IndexedDB can be full, evicted or simply
  // unavailable, in which case it sends the generationId alone. This check used
  // to sit above the block, so such a request was refused before the server
  // ever looked at the generation it was already holding — the shopper was told
  // "Missing required fields" while the render they had paid for completed here
  // and was discarded.
  //
  // Nothing in the block above reads the body (claim() takes only the id), so a
  // replay is now answered from the store whatever else the body carries.
  // Starting NEW work still needs the photo, which is what this now guards. A
  // claim taken on the way past has to be released, for the same reason the
  // rate-limit branch below releases it.
  if (!personImage || !frontProductImageUrl) {
    if (idemKey && ownsGeneration) await releaseClaim(idemKey);
    return res.status(400).json({ error: "Missing required fields: personImage and frontProductImageUrl are required." });
  }
  if (typeof personImage !== "string" || personImage.length * 0.75 > MAX_IMAGE_SIZE) {
    if (idemKey && ownsGeneration) await releaseClaim(idemKey);
    return res.status(400).json({ error: "Image too large. Maximum size is 5MB." });
  }

  // ── Rate limiting ─────────────────────────────────────────
  // Runs after the idempotency check so a page refresh replaying an already
  // completed generation does not burn a second slot against the user's quota.
  const rl = await checkRateLimit(req);
  if (!rl.allowed) {
    // This request may already own the claim. Releasing it before returning
    // matters: otherwise the claim sits there for CLAIM_STALE_MS and the
    // shopper's next attempt takes the shared_wait branch, blocking for the
    // full budget and reporting "Still working on your try-on" — turning an
    // instant, actionable 429 into a ~105s hang.
    if (idemKey && ownsGeneration) await releaseClaim(idemKey);
    if (rl.retryAfterSec) res.set("Retry-After", String(rl.retryAfterSec));
    return res.status(429).json({ error: rl.reason || "Too many requests." });
  }

  const work = (async () => {
    let person;
    try {
      person = decodeBase64Image(personImage);
    } catch {
      const err = new Error("The photo could not be read. Please try a different one.");
      err.status = 400;
      err.safe = true; // already written for a shopper — friendlyMessage passes it through
      throw err;
    }

    // Both product images are fetched from the Shopify CDN at once, but ONLY
    // THE FRONT IS WAITED ON before generation starts.
    //
    // This used to be one Promise.all over both fetches, which put the back
    // image on the critical path: a back image that stalled spent its entire
    // timeout before the front generation was allowed to begin, and the
    // shopper paid for that wait to receive a front-only result anyway.
    // Observed in production on 2026-09-04 — a run that took 53.8s spent 10s
    // of it waiting on a back image that never arrived.
    //
    // Reproduced and measured: from Cloud Run in asia-south1 the SECOND
    // concurrent request to cdn.shopify.com is the one that stalls, every
    // time, while the same pair of URLs fetches in under two seconds from
    // elsewhere. So the back image gets a longer budget of its own — it can
    // afford one, now that nothing waits on it — and the front no longer
    // shares its fate.
    const frontPromise = fetchImageAsBuffer(frontProductImageUrl);
    // A failed back-image FETCH and a product with no back image at all both
    // used to resolve to the same null, so the response could not tell them
    // apart and neither could we. `backFetchFailed` keeps that distinction so
    // backStatus below reports a fetch failure as "failed" rather than
    // mislabelling it "absent" — which is precisely how a real failure came
    // to look like a product that simply has no back photo.
    let backFetchFailed = false;
    const backPromise = backProductImageUrl
      ? fetchImageAsBuffer(backProductImageUrl, BACK_IMAGE_TIMEOUT_MS).catch((err) => {
          backFetchFailed = true;
          console.log(JSON.stringify({
            tag: "vto_back_image_fetch_failed",
            msg: String(err && err.message || "").slice(0, 200),
          }));
          return null;
        })
      : Promise.resolve(null);

    const frontImg = await frontPromise;

    const baseArgs = {
      personBuffer: person.buffer,
      personMime: person.mimeType,
      productTitle: safeTitle,
      fit: safeFit,
      garmentKind: safeKind,
      deadline,
    };

    // The back view is a bonus, exactly like the back image fetch above. A
    // failure there must not throw away a front result the shopper is already
    // waiting on — and has already been billed for. Only the front is fatal.
    //
    // The back chain resolves its own image first, so the front generation is
    // already in flight while the back image is still on the wire.
    const backChain = backPromise.then((backImg) =>
      backImg
        ? withRetry((state) => generateTryOn({ ...baseArgs, garment: backImg, view: "back" }, state), { deadline })
        : null
    );

    const [frontSettled, backSettled] = await Promise.allSettled([
      withRetry((state) => generateTryOn({ ...baseArgs, garment: frontImg, view: "front" }, state), { deadline }),
      backChain,
    ]);

    // Billing counts the calls that were actually made, which is now only
    // knowable after the back chain has settled.
    const backImg = await backPromise;

    // Both attempts bill whether or not they returned an image.
    recordCost(backImg ? 2 : 1).catch(() => {});

    if (frontSettled.status === "rejected") throw frontSettled.reason;

    // Why there is no back image, as three distinct answers rather than one
    // null. The response used to say only `backImage: null`, which the client
    // reads as "this product has no back photo" — so a back view that FAILED
    // looked exactly like one that was never configured, to the shopper and
    // to us. That is why "sometimes only the front shot is generated" could
    // be reported from session recordings but never counted from logs.
    //   absent — no back product image was configured for this product
    //   failed — a back image existed and its generation did not come back
    //   ok     — a back image was produced
    let backStatus = "absent";
    if (backImg) backStatus = backSettled.status === "fulfilled" && backSettled.value ? "ok" : "failed";
    else if (backFetchFailed) backStatus = "failed";

    if (backStatus === "failed") {
      // Structured, so the real rate is queryable next to vto_generation
      // rather than being buried in a warn string.
      console.log(JSON.stringify({
        tag: "vto_back_view_failed",
        reason: String(backSettled.reason?.message || "").slice(0, 200),
        status: backSettled.reason?.status || null,
        code: backSettled.reason?.code || null,
      }));
    }

    const frontResult = frontSettled.value;
    const backResult = backSettled.status === "fulfilled" ? backSettled.value : null;

    // The transcode can silently degrade to PNG (sharp missing, or a corrupt
    // buffer), so the mime is read back off what was actually produced rather
    // than assumed from config — otherwise the browser is told "webp" about
    // bytes that are a PNG, and every stored history entry inherits the lie.
    const [front, back] = await Promise.all([
      toOutputFormat(frontResult),
      backResult ? toOutputFormat(backResult) : Promise.resolve(null),
    ]);

    // The payload carries ONE mime for both images, so on the (rare) split
    // where only one of the two transcoded, both revert to the model's PNG
    // rather than one of them being mislabelled or thrown away.
    if (back && back.mimeType !== front.mimeType) {
      console.warn("[vto] transcode split between views, serving both as PNG");
      return { success: true, mimeType: "image/png", frontImage: frontResult, backImage: backResult, backStatus };
    }

    return {
      success: true,
      mimeType: front.mimeType,
      frontImage: front.base64,
      backImage: back ? back.base64 : null,
      backStatus,
    };
  })();

  if (idemKey) inflight.set(idemKey, work);

  let generated = false;
  try {
    const payload = await work;
    generated = true;
    if (idemKey) resultCache.set(idemKey, { at: Date.now(), payload });
    // Publish before responding, so a retry that arrives moments later finds
    // the result rather than an unfinished claim.
    let published = false;
    if (idemKey && ownsGeneration) {
      try { await putSuccess(idemKey, payload); published = idemEnabled(); }
      catch (err) { console.error("[vto] failed to publish result:", err.message); }
    }
    // Store the look for the carousel. Deliberately awaited rather than left to
    // run after the response: this is Cloud Run, and CPU is not guaranteed once
    // the response is sent, so a detached write would be killed at the freeze
    // about as often as it succeeded. Capped and swallowed, because a storage
    // problem must never cost the shopper a render that is already paid for.
    // Not gated on ownsGeneration: that flag is about the SHARED idempotency
    // claim and is only ever set when VTO_IDEM_BUCKET is configured, so reusing
    // it here meant a deploy without an idempotency bucket stored nothing and
    // said nothing about it. The right condition is "this request actually
    // generated", and reaching this line already means that — every cache hit,
    // in-flight join and shared-result path returns well above here.
    if (galleryEnabled()) {
      await Promise.race([
        saveLookSafely(idemKey, payload, { title: safeTitle, fit: safeFit, kind: safeKind, origin: req.headers.origin || "" }),
        new Promise((r) => setTimeout(r, GALLERY_SAVE_BUDGET_MS)),
      ]);
    }
    // A thumbs-down that named this id while it was still being generated here
    // was held back (takeDownLook()); now the generation has succeeded, it is
    // applied, before the id leaves `inflight`. Nothing between this line and
    // the response awaits, so a rating cannot slip in after it unnoticed. The
    // requester still gets the render it asked for.
    if (idemKey && takedownsInFlight.delete(idemKey)) {
      resultCache.delete(idemKey);
      await applyTakedown(idemKey, { generatedHere: true, stored: published ? "success" : "none" });
    }
    console.log(JSON.stringify({
      tag: "vto_complete",
      generationId: idemKey,
      durationMs: Date.now() - startedAt,
      hasBack: !!payload.backImage,
    }));
    return res.status(200).json(payload);
  } catch (error) {
    console.error("[vto] generation error:", error.status || "", error.message);

    // A product-image failure is ours, not the shopper's, and it happens before
    // the first model call — nothing was generated and nothing was billed. So
    // give the try-on slot back rather than charging one of their five for our
    // CDN going quiet. Scoped to exactly that error code: anything that got as
    // far as a model call has been paid for, and refunding it would buy a free
    // retry at our expense.
    if (error && error.code === "product_image") {
      const refunded = await refundRateLimit(req).catch(() => false);
      console.log(JSON.stringify({ tag: "vto_ratelimit_refund", refunded, reason: "product_image" }));
    }

    const status = mapErrorStatus(error, res);
    const message = friendlyMessage(error);
    if (idemKey && ownsGeneration) {
      // Record every outcome, including 5xx. Releasing the claim on 5xx used to
      // look like the generous choice — leave the id open so a retry can run —
      // but the model call has usually already been billed by the time we get
      // here, and the client used to retry the SAME id. Each retry re-claimed
      // and re-generated: up to three billed generations for one try-on.
      // Upstream blips are already retried inside withRetry(), so the retry
      // budget is spent before this point either way.
      //
      // This is the contract the client is written against: a failure recorded
      // here is REPLAYED for that id, so re-sending it can never produce a
      // different answer. assets/vto.js therefore makes exactly one attempt and
      // sends the shopper to the error screen, whose "Try Again" mints a fresh
      // id — one deliberate, user-initiated charge. Change one side and the
      // other stops making sense.
      //
      // `retryable` is recorded for that human decision, not read by any code
      // path: getOutcome() replays failures whatever it says.
      await putFailure(idemKey, status, message, status >= 500);
    }
    return res.status(status).json({ error: message });
  } finally {
    if (idemKey) {
      inflight.delete(idemKey);
      // A thumbs-down held back for a generation that then FAILED is dropped:
      // the id never produced anything, so there is nothing to take down and
      // nothing that may be written for it. (After a success, an entry left
      // here is a second rating that arrived while the first was being
      // applied, which has already done everything it would.)
      if (takedownsInFlight.delete(idemKey)) {
        console.log(JSON.stringify({ tag: "vto_takedown_dropped", generationId: idemKey, why: generated ? "already_applied" : "generation_failed" }));
      }
    }
  }
});


// ── Feedback ─────────────────────────────────────────────────────────────
//
// One record per rated generation. Deliberately narrow: it carries no photo,
// no generated image and nothing that identifies a person — only the render's
// own id, what was rendered, and what the shopper thought of it.
//
// The useful column is sizeRecommended against sizeChosen. That is where the
// fit engine and a real body disagree, and it is the number that would tell you
// to re-cut a size rather than re-word a page.
const ALLOWED_RATINGS = new Set(["up", "down"]);
const ALLOWED_REASONS = new Set(["not_my_face", "garment_wrong", "fit_off", "poor_quality"]);

// The feedback protocol version of the only storefront allowed to take a look
// down. assets/vto.js sends `fbv: 2` from the release that rates the look
// actually on screen: each history entry keeps its own generationId. The
// release before it rated whatever render was newest, even with an older look
// reopened from Recent try-ons — so its thumbs-down named the WRONG look, and
// with ratings now able to arrive (Access-Control-Allow-Credentials) it would
// take that wrong look down. Anything that is not exactly 2 is recorded and
// otherwise ignored.
const TAKEDOWN_FBV = 2;

function shortId(raw, max) {
  return String(raw ?? "").replace(/[^\w.-]/g, "").slice(0, max);
}

// A real rating is ~300 bytes. Anything far past that is not one, and is not
// worth handing to JSON.parse.
const FEEDBACK_MAX_BYTES = 4096;

// The rating as an object, whatever it arrived as. The functions framework
// parses application/json into an object, text/plain into a string, and
// anything else into a Buffer. The storefront sends a text/plain beacon as its
// fallback because text/plain is CORS-safelisted (no preflight to fail), so a
// string carrying JSON is a first-class shape here, not a malformed one.
// Whatever comes back still goes through exactly the same validation below.
function feedbackBody(raw) {
  if (raw && typeof raw === "object" && !Buffer.isBuffer(raw)) return Array.isArray(raw) ? {} : raw;
  const size = typeof raw === "string" ? Buffer.byteLength(raw) : Buffer.isBuffer(raw) ? raw.length : 0;
  if (!size || size > FEEDBACK_MAX_BYTES) return {};
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function handleFeedback(req, res) {
  const b = feedbackBody(req.body);
  const generationId = sanitizeGenerationId(b.generationId);
  const rating = ALLOWED_RATINGS.has(b.rating) ? b.rating : null;
  // Recorded as sent when it is a small integer, so a future client version is
  // visible in the logs; only exactly TAKEDOWN_FBV may take anything down.
  const fbv = Number.isInteger(b.fbv) && b.fbv >= 0 && b.fbv < 1000 ? b.fbv : null;

  // Without an id there is nothing to attach the rating to, and a rating that
  // is not "up" or "down" is not a rating.
  if (!generationId || !rating) {
    return res.status(400).json({ error: "Bad feedback payload" });
  }

  // Per address, like the try-on limit and on the same key. Origin is the only
  // other check on this route and anything outside a browser can write it, so
  // this is what stops one script tombstoning the whole carousel. Over the
  // limit the rating is neither recorded nor acted on, and the answer is a 429
  // rather than a silent 204: the storefront ignores the response either way,
  // so no shopper sees a difference, and a 429 shows up as itself in the
  // request logs where a 204 would hide that anything was refused.
  const limit = await checkFeedbackLimit(req);
  if (!limit.allowed) {
    console.log(JSON.stringify({ tag: "vto_feedback_limited", rating, fbv }));
    if (limit.retryAfterSec) res.set("Retry-After", String(limit.retryAfterSec));
    return res.status(429).json({ error: "Too many ratings." });
  }

  const record = {
    tag: "vto_feedback",
    generationId,
    rating,
    reason: ALLOWED_REASONS.has(b.reason) ? b.reason : null,
    productId: shortId(b.productId, 24) || null,
    variantId: shortId(b.variantId, 24) || null,
    sizeRecommended: shortId(b.sizeRecommended, 8).toUpperCase() || null,
    sizeChosen: shortId(b.sizeChosen, 8).toUpperCase() || null,
    // null = the older storefront, whose generationId can name the wrong look
    // (see TAKEDOWN_FBV). Worth filtering on before trusting the id.
    fbv,
    at: new Date().toISOString(),
  };

  // Cloud Logging is the store for now: queryable by tag, retained by the
  // project's log policy, and it needs no bucket, schema or migration. Move it
  // to a table when there is enough of it to be worth querying properly.
  console.log(JSON.stringify(record));

  // A thumbs-down from the current storefront takes the look down. Whatever
  // went wrong — wrong face, wrong garment, wrong fit — it is not the image to
  // put in front of the next shopper, and the person best placed to judge that
  // has just said so. Awaited, because the rating is sent as the page goes away
  // and a detached write would race the instance freeze.
  if (rating === "down" && fbv === TAKEDOWN_FBV) {
    await takeDownLook(generationId);
  }

  // 204 rather than 200: the storefront sends this fire-and-forget, and there
  // is nothing the client should do with a response to it.
  return res.status(204).send("");
}

// Everything that still holds a copy of one render, taken out of reach.
//   • the carousel: a tombstone, and looks/<id>/ deleted only while the look is
//     fresh. hide() in lib/gallery-store.js takes the generationId, finds the
//     look (its lookId; or, while fresh, one the old backend stored under the
//     generationId itself) and says why.
//   • result/<generationId>.json in the idempotency bucket: front AND back
//     images, for a day, to anyone who POSTs the generationId. The gallery no
//     longer shows that id (it shows the lookId), but whoever rated the look
//     holds it.
//   • this instance's resultCache, which serves the same payload for five
//     minutes. Other instances' caches cannot be reached from here; an entry
//     there only exists on the instance that generated the look, and expires
//     within RESULT_TTL_MS.
//
// Only for an id that names something real. Any UUID passes validation, and
// this used to write a gallery tombstone and a "removed" outcome for whatever
// it was given: a script sending forged ratings for random UUIDs filled hidden/
// until the listing that hides looks was cut short (lib/gallery-store.js
// listLooks()).
//
// What counts as real, and nothing else:
//   • a try-on this instance generated: in resultCache, or still in `inflight`
//     — and an in-flight one only once it has SUCCEEDED. It may yet fail (a
//     product image off the allowlist is refused before any model call), and a
//     failure proves nothing, so the takedown is held in takedownsInFlight and
//     the try-on applies it on success (or drops it on failure) before the id
//     leaves `inflight`.
//   • a SUCCESS outcome in the idempotency bucket, or an earlier "removed" one
//     (only ever written over a success) — storedOutcome(), a metadata read.
//   • a look stored under the lookId (or, fresh only, the old layout): decided
//     inside hide().
// Never a bare claim, and never a failure outcome: anyone can have either
// written for any id, free of charge (the product-image 400 refunds its try-on
// slot and still records a failure; a POST without a photo takes a claim on its
// way to its 400). Otherwise nothing is written (hide() logs
// vto_gallery_hide_skipped) and the caller answers exactly as it would have.
async function takeDownLook(generationId) {
  if (inflight.has(generationId)) {
    takedownsInFlight.add(generationId);
    resultCache.delete(generationId);
    console.log(JSON.stringify({ tag: "vto_takedown_deferred", generationId }));
    return;
  }
  const generatedHere = resultCache.delete(generationId);
  const stored = idemEnabled() ? await storedOutcome(generationId) : "none";
  await applyTakedown(generationId, { generatedHere, stored });
}

// Ids a thumbs-down named while this instance was still generating them. See
// takeDownLook(); the try-on handler consumes each entry before its id leaves
// `inflight`.
const takedownsInFlight = new Set();

// `stored` is storedOutcome()'s answer for the id ("none" without the store).
async function applyTakedown(generationId, { generatedHere, stored }) {
  // Without VTO_IDEM_BUCKET there is nothing shared to ask, and a thumbs-down
  // that lands on another instance than the one still saving the look would
  // otherwise be skipped and the look published. So every id counts, as before
  // the known-id rule: the tombstone is written unconditionally, and the
  // listing fails closed if hidden/ ever grows past its cap. That mode is for
  // dev and test deployments only; production always sets VTO_IDEM_BUCKET
  // (deploy.sh does, with a default).
  const known = !idemEnabled() || generatedHere
    // Only a TAGGED "removed" is proof: an untagged one ("legacy-removed")
    // came from an older backend that redacted any id it was sent.
    || stored === "success" || stored === "removed"
    // Storage trouble is not something a caller can cause, and a real takedown
    // that cannot tell should still reach the gallery. Logged, because a
    // misconfigured idempotency bucket would quietly make every id "known".
    || stored === "unknown";
  if (stored === "unknown" && !generatedHere) {
    console.warn(JSON.stringify({ tag: "vto_takedown_store_unknown", generationId }));
  }
  // First, so that hide() knows whether the generationId still replays anything.
  const redacted = stored === "success" ? await redactOutcome(generationId) : false;
  // Whether a POST of this id can still return the images, once the above is
  // done. Only when it cannot may the generationId appear in a public name
  // (hide()'s hidden/<generationId> for an old instance's save): it then
  // replays a 410. Without the shared store the generating instance's cache
  // could still answer for it, so never there.
  const replaysNothing = idemEnabled() && stored !== "unknown" && (stored !== "success" || redacted);
  if (galleryEnabled()) {
    try {
      await hideLook(generationId, "shopper_rated_down", { known, nameGenerationId: known && replaysNothing });
    } catch (err) {
      console.error("[vto] takedown failed:", err?.message || err);
    }
  }
}

/**
 * GET /gallery?limit=10 — a random sample of stored looks for the carousel.
 *
 * Sampled server-side from a newest-first pool rather than returning the pool
 * itself: the client would otherwise have to receive every URL in the bucket to
 * pick ten, and that payload grows forever now that nothing expires.
 */
async function handleGallery(req, res) {
  if (!galleryEnabled()) {
    // Not an error. The carousel falls back to the seeded theme assets, which
    // is exactly what should happen before any real look exists.
    return res.status(200).json({ looks: [] });
  }
  const asked = Number(req.query?.limit);
  const limit = Number.isFinite(asked) ? Math.min(Math.max(1, Math.trunc(asked)), GALLERY_LIMIT_MAX) : 10;

  try {
    const pool = await galleryPool();
    // Fisher-Yates over a copy. Sampling here and not on the client is also
    // what stops one shopper's look leading the strip for everyone.
    const picks = pool.looks.slice();
    for (let i = picks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [picks[i], picks[j]] = [picks[j], picks[i]];
    }
    // The first `limit` picks — unless the hidden/ listing behind the pool was
    // cut short, in which case each pick's tombstone is checked before it is
    // served (lib/gallery-store.js servableLooks()). A taken-down look must
    // never come back because hidden/ grew past the listing cap.
    const shown = await servableLooks(picks, limit, pool);
    // Short cache: the pool changes as shoppers generate, and a stale carousel
    // is harmless, but a CDN holding one sample for hours would show every
    // shopper the same ten.
    res.set("Cache-Control", "public, max-age=60");
    // The URL and nothing else. It names the look by its lookId, which replays
    // nothing; no field here may ever carry a generationId.
    return res.status(200).json({
      looks: shown.map((l) => ({ url: l.url })),
      total: pool.looks.length,
    });
  } catch (err) {
    console.error("[vto] gallery endpoint failed:", err?.message || err);
    return res.status(200).json({ looks: [] });
  }
}

// Map an upstream failure onto the status codes assets/vto.js already knows
// how to phrase for the customer.
function mapErrorStatus(error, res) {
  const status = error?.status;
  const code = error?.code || error?.error?.code || "";
  const msg = error?.message || "";

  if (code === "product_image") return 400;
  if (code === "moderation_blocked" || /safety filter|SAFETY|PROHIBITED_CONTENT|BLOCKLIST/.test(msg)) {
    return 422;
  }
  if (status === 429) {
    // 429 from Gemini is either a per-minute rate limit or an exhausted quota.
    // Both read to the shopper as "busy, try again shortly".
    res.set("Retry-After", "30");
    return 429;
  }
  if (status === 401 || status === 403) {
    // Our credentials, not the shopper's problem — never surface as a 403,
    // which the client phrases as "can't process this request from here".
    return 500;
  }
  if (status === 400 && /image|size|format|dimension/i.test(msg)) return 400;
  if (status === 408 || status === 504 || /timed out|aborted/i.test(msg)) {
    res.set("Retry-After", "10");
    return 503;
  }
  if (status >= 500 || /fetch failed|network/i.test(msg)) {
    res.set("Retry-After", "10");
    return 503;
  }
  if (status === 400) return 400;
  return 500;
}

function friendlyMessage(error) {
  const code = error?.code || error?.error?.code || "";
  const msg = error?.message || "";
  if (error?.safe && msg) return msg;
  if (code === "product_image") {
    return "This product's images couldn't be loaded for try-on. Please try another product.";
  }
  if (code === "moderation_blocked" || /safety filter|SAFETY|PROHIBITED_CONTENT|BLOCKLIST/.test(msg)) {
    return "This photo could not be processed. Please try a clear, fully-clothed, front-facing photo.";
  }
  if (error?.status === 401 || error?.status === 403) {
    return "The try-on service is temporarily unavailable. Please try again shortly.";
  }
  if (error?.status === 429) return "The try-on service is busy right now. Please try again in a moment.";
  if (error?.status >= 500 || /timed out|fetch failed|network|aborted/i.test(msg)) {
    return "The try-on service is having trouble. Please try again in a moment.";
  }
  // Upstream 400s quote the raw API complaint, which is developer-facing and
  // occasionally leaks request internals. Never hand that to a shopper.
  if (error?.status === 400) return "That photo couldn't be used for try-on. Please try a different one.";
  return "Failed to generate try-on images. Please try again.";
}

// Per-model request shape. Only the 3.x line accepts thinkingConfig; sending
// it to gemini-2.5-flash-image is an INVALID_ARGUMENT, so the fallback model
// has to be given a different config rather than the same one.
function modelConfig(model) {
  const isV3 = /gemini-3/.test(model);
  const config = {
    // Both modalities are required. An IMAGE-only request is rejected.
    responseModalities: ["TEXT", "IMAGE"],
    safetySettings: SAFETY_SETTINGS,
    imageConfig: { aspectRatio: IMAGE_ASPECT_RATIO, imageSize: IMAGE_SIZE },
  };
  if (isV3) {
    config.thinkingConfig = { thinkingLevel: THINKING_LEVEL, includeThoughts: false };
  }
  return config;
}

// The SDK's abortSignal is documented as client-side only: it stops us waiting,
// it does not stop the billed work upstream. That is still the behaviour we
// want — the alternative is holding the shopper past the function's own
// --timeout and handing them the platform's opaque 504 instead of our error.
async function callWithDeadline(params, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await getAI().models.generateContent({
      ...params,
      config: { ...params.config, abortSignal: controller.signal },
    });
  } catch (err) {
    if (controller.signal.aborted) {
      const timeout = new Error(`Try-on generation timed out after ${Math.round(timeoutMs / 1000)}s`);
      timeout.status = 504;
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Finish reasons that mean the request itself is unacceptable — retrying or
// swapping models reproduces them exactly, so they are mapped to a 422 the
// client already phrases as "try a clearer photo".
const BLOCKING_FINISH_REASONS = new Set([
  "SAFETY", "IMAGE_SAFETY", "PROHIBITED_CONTENT", "IMAGE_PROHIBITED_CONTENT",
  "BLOCKLIST", "SPII", "RECITATION", "IMAGE_RECITATION",
]);

async function generateWithGemini({ personBuffer, personMime, garment, productTitle, view, fit, garmentKind, deadline }, modelOverride) {
  const model = modelOverride || PRIMARY_MODEL;
  const config = modelConfig(model);
  const prompt = view === "front"
    ? getFrontViewPrompt(productTitle, fit, garmentKind)
    : getBackViewPrompt(productTitle, fit, garmentKind);

  const timeout = Math.max(5000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  try {
    const startedAt = Date.now();
    const response = await callWithDeadline({
      model,
      // Order matters: the prompt refers to "image 1" (the customer) and
      // "image 2" (the garment), and the model reads the parts in sequence.
      contents: [{
        role: "user",
        parts: [
          { text: prompt },
          { inlineData: { mimeType: personMime, data: personBuffer.toString("base64") } },
          { inlineData: { mimeType: garment.mimeType, data: garment.buffer.toString("base64") } },
        ],
      }],
      config,
    }, timeout);

    const candidate = response?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const finishReason = candidate?.finishReason || "";
    const blockReason = response?.promptFeedback?.blockReason || "";
    const usage = response?.usageMetadata || {};

    // 3.x models can emit interim reasoning images alongside the final one.
    // Those carry thought:true, and taking the first inlineData part blindly
    // would ship a half-finished render.
    const imagePart = parts.find((p) => p.inlineData?.data && !p.thought);

    console.log(JSON.stringify({
      tag: "vto_generation",
      model,
      view,
      garmentKind: garmentKind || "top",
      aspectRatio: IMAGE_ASPECT_RATIO,
      imageSize: IMAGE_SIZE,
      durationMs: Date.now() - startedAt,
      hasImage: !!imagePart,
      finishReason,
      blockReason,
      partsCount: parts.length,
      thoughtParts: parts.filter((p) => p.thought).length,
      promptTokens: usage.promptTokenCount,
      candidatesTokens: usage.candidatesTokenCount,
      totalTokens: usage.totalTokenCount,
      safetyRatings: (candidate?.safetyRatings || []).map((r) => `${r.category}:${r.probability}`),
    }));

    if (!imagePart) {
      if (blockReason || BLOCKING_FINISH_REASONS.has(finishReason)) {
        const err = new Error(`Blocked by safety filter (${blockReason || finishReason}) on the ${view} view`);
        err.code = "moderation_blocked";
        err.status = 422;
        throw err;
      }
      // NO_IMAGE / IMAGE_OTHER / MAX_TOKENS: the request was accepted and
      // billed, the model just answered with text instead of a picture. One
      // attempt on the OTHER model is worth making; three more on the same one
      // is not, since every attempt is another charge. So this is handed to the
      // fallback below and explicitly withheld from withRetry.
      const err = new Error(`No image generated for ${view} view (${finishReason || "no finish reason"})`);
      err.status = 502;
      err.noRetry = true;
      throw err;
    }
    return imagePart.inlineData.data;
  } catch (rawError) {
    const error = normalizeError(rawError);
    // Fall back to the secondary model only for problems that look like the
    // primary model itself being unavailable/withdrawn or refusing to render —
    // not for safety blocks or bad input, which fail identically on 2.5.
    const status = error?.status;
    const msg = error?.message || "";
    const modelUnavailable =
      status === 404 ||
      /NOT_FOUND|is not found|not supported|does not exist/i.test(msg) ||
      (status === 400 && /model/i.test(msg));
    const producedNothing = status === 502 && /No image generated/.test(msg);

    // Within Gemini, only hop 3.1 -> 2.5 when the model itself is missing.
    // That case costs nothing (a 404 is not a generation), so it is worth
    // trying before leaving the provider. Anything else — including a refusal
    // to produce an image — is handed up to the router, which decides whether
    // OpenAI is worth a second charge.
    if (
      !modelOverride && model === PRIMARY_MODEL && GEMINI_FALLBACK_MODEL &&
      modelUnavailable && deadline - Date.now() > MIN_MS_FOR_RETRY
    ) {
      console.warn(`[vto] ${PRIMARY_MODEL} unavailable, retrying with ${GEMINI_FALLBACK_MODEL}:`, msg);
      return generateWithGemini(
        { personBuffer, personMime, garment, productTitle, view, fit, garmentKind, deadline },
        GEMINI_FALLBACK_MODEL
      );
    }
    error.producedNothing = producedNothing;
    throw error;
  }
}


// ── OpenAI, the cross-provider fallback ──────────────────────────────────────
//
// A different engine entirely, not another Gemini model — which is the point.
// When Gemini is down, rate-limiting us, or simply declining to render, another
// Google model is likely to do the same thing; gpt-image-2 is not.
//
// The SDK is imported on first use rather than at module scope. It is a large
// dependency on a path that most requests never touch, and every cold start
// would otherwise pay to parse it.
let _openaiPromise = null;
function loadOpenAI() {
  if (!_openaiPromise) {
    _openaiPromise = import("openai").catch((err) => {
      console.error("[vto] openai SDK unavailable:", err.message);
      return null;
    });
  }
  return _openaiPromise;
}

async function generateWithOpenAI({ personBuffer, personMime, garment, productTitle, view, fit, garmentKind, deadline }) {
  const mod = await loadOpenAI();
  if (!mod) throw new Error("OpenAI fallback is not installed");
  const { default: OpenAI, toFile } = mod;

  const model = OPENAI_MODEL;
  const prompt = view === "front"
    ? getFrontViewPrompt(productTitle, fit, garmentKind)
    : getBackViewPrompt(productTitle, fit, garmentKind);
  const timeout = Math.max(5000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const client = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    maxRetries: 0,   // the deadline-aware loop above is the only retry
  });

  // The garment file went over with NO extension. OpenAI's edit endpoint
  // reads the filename as well as the type and answers a bare name with
  // "Expected file type to be a supported format: .jpeg, .jpg, .png, .gif,
  // .webp but got none" — so every time this fallback was reached for a
  // garment it could be refused before the model saw it. The person file was
  // fine only because it was hardcoded "person.jpg", which is its own bug:
  // that name claimed JPEG for whatever the shopper actually uploaded.
  //
  // gpt-image-2 accepts png, webp and jpg, which covers everything
  // GEMINI_INPUT_MIMES lets through except heic/heif; those get .jpg as
  // before, which is no worse than the unconditional .jpg this replaces.
  const extFor = (mime) => (
    { "image/png": "png", "image/webp": "webp", "image/jpeg": "jpg" }[mime] || "jpg"
  );
  const personExt = extFor(personMime);
  const garmentExt = extFor(garment.mimeType);
  const [personFile, garmentFile] = await Promise.all([
    toFile(personBuffer, `person.${personExt}`, { type: personMime || "image/jpeg" }),
    toFile(garment.buffer, `garment-${view}.${garmentExt}`, { type: garment.mimeType }),
  ]);

  const startedAt = Date.now();
  const response = await client.images.edit({
    model,
    // Same order the prompt names: image 1 is the customer, image 2 the garment.
    image: [personFile, garmentFile],
    prompt,
    size: OPENAI_IMAGE_SIZE,
    quality: OPENAI_QUALITY,
    moderation: OPENAI_MODERATION,
    // PNG on purpose. Both providers hand back PNG so toOutputFormat() is the
    // single place the wire format is decided — otherwise the two paths could
    // disagree about what the browser receives.
    output_format: "png",
    n: 1,
  }, { timeout });

  const b64 = response?.data?.[0]?.b64_json;
  const usage = response?.usage || {};
  console.log(JSON.stringify({
    tag: "vto_generation",
    provider: "openai",
    model,
    view,
    size: OPENAI_IMAGE_SIZE,
    durationMs: Date.now() - startedAt,
    hasImage: !!b64,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  }));

  if (!b64) {
    const err = new Error(`No image generated for ${view} view (openai)`);
    err.status = 502;
    err.noRetry = true;
    throw err;
  }
  return b64;
}

// ── Router ───────────────────────────────────────────────────────────────────
//
// Gemini first, OpenAI only when Gemini's failure is the kind another provider
// could actually fix.
//
// It must NOT fail over on anything caused by the request itself: a safety
// block, an unreadable photo, a product image that will not load. Those fail
// identically on gpt-image-2, so failing over buys the same answer twice and
// charges for both.
//
// Nor more than once per view: `state` is the per-view object withRetry()
// carries across attempts, and once OpenAI has been tried for this view it is
// not tried again, whatever Gemini does next.
function shouldFailOver(err, deadline, state) {
  if (state?.openaiTried) return false;
  if (!OPENAI_FALLBACK_ENABLED) return false;
  if (!process.env.OPENAI_API_KEY) return false;
  if (deadline - Date.now() < MIN_MS_FOR_RETRY) return false;

  const status = err?.status;
  const code = err?.code || "";
  const msg = err?.message || "";

  // The shopper's own input. Another provider changes nothing.
  if (code === "product_image") return false;
  if (code === "moderation_blocked") return false;
  if (/safety filter|SAFETY|PROHIBITED_CONTENT|BLOCKLIST/.test(msg)) return false;
  if (status === 400) return false;

  // Provider trouble, or a flat refusal to render: worth the second engine.
  if (err?.producedNothing) return true;
  if (status === 401 || status === 403) return true;   // our Gemini credentials
  if (status === 404) return true;                     // no usable Gemini model
  if (status === 429) return true;                     // Gemini quota
  if (status === 504 || status >= 500) return true;
  return /fetch failed|network|timed out|aborted/i.test(msg);
}

// A 429 from Gemini is two very different things wearing one status code.
//
//   "Resource has been exhausted (e.g. check quota)"  — a RATE limit. The front
//       and back views are generated concurrently, so the pair can trip a
//       per-minute image quota on its own. It clears in seconds.
//
//   "Your prepayment credits are depleted"            — a BILLING wall. No
//       amount of waiting lifts it.
//
// Only the first is worth waiting for, and telling them apart matters because
// the alternative is expensive: gpt-image-2 takes 45-49s measured, against
// Gemini's 12s, and bills a second generation. Answering a limit that would
// have lifted in two seconds with a 45-second fallback is the wrong trade.
function isTransientGeminiLimit(err) {
  if (!err || err.status !== 429) return false;
  const msg = String(err.message || "");
  // Anything that names money is a wall, not a queue.
  if (/prepayment|credits?\s+(are\s+)?depleted|billing|payment|free tier|upgrade/i.test(msg)) return false;
  return true;
}

// `state` is withRetry()'s per-view object; see shouldFailOver().
async function generateTryOn(args, state = { openaiTried: false }) {
  try {
    return await generateWithGemini(args);
  } catch (err) {
    let error = normalizeError(err);

    // Ride out a rate limit on Gemini before paying OpenAI to do the same work
    // slower. Short waits, because the limit is per-minute and the shopper is
    // already watching a spinner; and never past the request's own deadline.
    if (isTransientGeminiLimit(error)) {
      for (let i = 0; i < GEMINI_LIMIT_RETRIES; i++) {
        // Jitter, so the front and back views stop retrying in lockstep and
        // colliding on the same busy moment they just collided on.
        const wait = Math.round(GEMINI_LIMIT_BACKOFF_MS * Math.pow(2, i) * (0.75 + Math.random() * 0.5));
        if (args.deadline - Date.now() < wait + MIN_MS_FOR_RETRY) break;
        console.log(JSON.stringify({
          tag: "vto_gemini_ratelimit_retry", view: args.view, attempt: i + 1, waitMs: wait,
        }));
        await new Promise((r) => setTimeout(r, wait));
        try {
          return await generateWithGemini(args);
        } catch (retryErr) {
          error = normalizeError(retryErr);
          if (!isTransientGeminiLimit(error)) break;
        }
      }
    }

    if (!shouldFailOver(error, args.deadline, state)) throw error;

    console.warn(`[vto] gemini failed (${error.status || "?"}: ${error.message}), falling over to ${OPENAI_MODEL}`);
    // Set before the call, not after it: a fallback that throws has still been
    // tried (and may have been billed), and that is what has to stop the next
    // attempt from trying again.
    state.openaiTried = true;
    try {
      const b64 = await generateWithOpenAI(args);
      console.log(JSON.stringify({ tag: "vto_failover", to: "openai", view: args.view, from: error.status || null }));
      return b64;
    } catch (fallbackErr) {
      // Report the ORIGINAL failure. The fallback erroring too is a detail of
      // our recovery, and the first error is the one that describes what went
      // wrong with the try-on.
      console.error("[vto] openai fallback also failed:", normalizeError(fallbackErr).message);
      // Gemini's error is usually a retryable 5xx/429, so withRetry() runs
      // this chain again — and it should: a Gemini blip that clears two
      // seconds later is exactly what that retry is for. What it must not do
      // is bill OpenAI on every pass (it used to: three fallback
      // charges for one view). state.openaiTried, set above, makes
      // shouldFailOver() refuse on every later attempt, so the retries are
      // Gemini-only and OpenAI is called at most once per view per request.
      // An earlier fix marked this error noRetry instead, which also killed
      // the Gemini retry — a fast OpenAI refusal (429, out of credits) turned a
      // momentary Gemini 5xx into a failed try-on.
      throw error;
    }
  }
}

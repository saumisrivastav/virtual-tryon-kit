// Cross-instance idempotency for VTO generations.
//
// The in-memory Maps in api/virtual-tryon.js only dedupe within a single
// container. That is not enough in production: the function runs on Cloud Run,
// and when the storefront re-fires a generation after a navigation the original
// instance is still busy with the first request, so the retry is routed to a
// different instance whose maps are empty — and it starts a whole second
// generation. Observed in production as one generationId completing twice on
// two instances, four model calls billed for one try-on, and zero
// vto_idempotent_hit log lines.
//
// The fix is a claim + result store all instances can see. Exactly one caller
// wins an atomic create-if-absent on claim/<id>; it runs the generation and
// writes result/<id>. Everyone else polls for that object instead of spending.
//
// GCS rather than Firestore because a result holds two base64 images. Two WebPs
// are ~272KB today, but the model returns PNG and the webp transcode is allowed
// to degrade to passthrough (~1.5MB each), which would silently blow
// Firestore's 1MiB document limit.
//
// A shopper's thumbs-down replaces a stored result with a "removed" outcome
// (redactOutcome below), so the images it held stop being replayable.
//
// Every outcome this code writes is tagged with what it is, in the object's
// custom metadata (OUTCOME_TAG below), so storedOutcome() can tell a real
// try-on from a failure or a takedown with one metadata read, without
// downloading a result that can hold two images.
//
// Disabled by leaving VTO_IDEM_BUCKET unset, in which case every call is a
// no-op and the caller falls back to in-memory behaviour.

import { Storage } from "@google-cloud/storage";

const BUCKET = (process.env.VTO_IDEM_BUCKET || "").trim();

// A claim older than this is treated as abandoned — the instance holding it
// died, was evicted, or timed out. Without this a crashed owner would wedge
// that generationId until the lifecycle rule swept it.
//
// It must outlast the longest a LIVE owner can hold the claim, which is the
// function's own --timeout (240s in deploy.sh), not the 150s per-call timeout
// it used to match. A slow generation is allowed up to VTO_BUDGET_MS (210s), so
// at 150s a second instance could decide a perfectly healthy claim was stale,
// take it over, and bill the same try-on twice. 250s sits just past the
// platform's hard stop: by then the owner has either written its result or
// been killed. deploy.sh sets it explicitly so it moves with --timeout.
const CLAIM_STALE_MS = Number(process.env.VTO_CLAIM_STALE_MS || 250000);
const POLL_INTERVAL_MS = Number(process.env.VTO_POLL_INTERVAL_MS || 1500);

let _bucket = null;
function bucket() {
  if (!BUCKET) return null;
  if (!_bucket) _bucket = new Storage().bucket(BUCKET);
  return _bucket;
}

export function idemEnabled() {
  return !!BUCKET;
}

const claimPath = (id) => `claim/${id}.json`;
const resultPath = (id) => `result/${id}.json`;

// The custom-metadata key every result/ object is written with, and its values.
// Read by storedOutcome(); never by the replay path, which reads the body.
const OUTCOME_TAG = "vtoOutcome";
const TAG_SUCCESS = "success";
const TAG_FAILURE = "failure";
const TAG_REMOVED = "removed";
const resultOpts = (tag) => ({
  resumable: false,
  contentType: "application/json",
  metadata: { metadata: { [OUTCOME_TAG]: tag } },
});

async function readJson(name) {
  const b = bucket();
  if (!b) return null;
  try {
    const [buf] = await b.file(name).download();
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    // 404 is the normal "not there yet" case on the polling path.
    if (err?.code === 404) return null;
    throw err;
  }
}

// Returns the stored outcome for a generation, or null if it has not finished.
// Shape: { ok: true, payload } | { ok: false, status, message }
export async function getOutcome(id) {
  return readJson(resultPath(id));
}

// Atomically claim a generation. ifGenerationMatch: 0 only succeeds when the
// object does not exist, so exactly one caller across all instances wins.
// Returns true if this process now owns the generation.
export async function claim(id) {
  const b = bucket();
  if (!b) return true;
  const body = JSON.stringify({ at: Date.now(), pid: process.pid });
  try {
    await b.file(claimPath(id)).save(body, {
      resumable: false,
      contentType: "application/json",
      preconditionOpts: { ifGenerationMatch: 0 },
    });
    return true;
  } catch (err) {
    if (err?.code !== 412) throw err;
  }

  // Someone already holds it. Take over only if their claim has gone stale.
  let existing = null;
  try {
    existing = await readJson(claimPath(id));
  } catch {
    return false;
  }
  if (!existing || Date.now() - (existing.at || 0) < CLAIM_STALE_MS) return false;

  // Re-save against the generation we just read, so if two instances both spot
  // the same stale claim only one of them takes it over.
  try {
    const [meta] = await b.file(claimPath(id)).getMetadata();
    await b.file(claimPath(id)).save(JSON.stringify({ at: Date.now(), pid: process.pid }), {
      resumable: false,
      contentType: "application/json",
      preconditionOpts: { ifGenerationMatch: meta.generation },
    });
    console.log(JSON.stringify({ tag: "vto_claim_takeover", generationId: id }));
    return true;
  } catch {
    return false;
  }
}

export async function putSuccess(id, payload) {
  const b = bucket();
  if (!b) return;
  await b.file(resultPath(id)).save(JSON.stringify({ ok: true, at: Date.now(), payload }), resultOpts(TAG_SUCCESS));
}

// Failures are stored too. A waiter that only ever looked for a success would
// poll until its budget expired every time the owner legitimately failed
// (moderation blocks, unreadable photo), turning a fast 422 into a slow one.
export async function putFailure(id, status, message, retryable = false) {
  const b = bucket();
  if (!b) return;
  try {
    await b.file(resultPath(id)).save(
      JSON.stringify({ ok: false, at: Date.now(), status, message, retryable }),
      resultOpts(TAG_FAILURE)
    );
  } catch (err) {
    console.error("[vto] failed to record failure outcome:", err.message);
  }
}

// The outcome recorded for a look a shopper has taken down.
export const REMOVED_STATUS = 410;
export const REMOVED_MESSAGE = "This try-on is no longer available.";

// Take a finished generation's payload out of result/<id>.json.
//
// That object holds the front AND back images for a day (the bucket's
// lifecycle rule), and getOutcome() hands it to anyone who POSTs the id. The
// gallery URL used to show that very id; it now shows a one-way lookId
// (lib/gallery-store.js lookIdFor()), but the shopper who rated the look still
// holds the id, so a look rated down, whose gallery objects were just deleted,
// would otherwise stay fully retrievable through here.
//
// Overwritten with a failure outcome rather than deleted, on purpose. A deleted
// result leaves the claim in place, so a replay of the id would sit in
// waitForOutcome() for the whole budget and then, once the claim went stale,
// take it over and generate — and bill — the look again. A stored outcome is
// replayed at once as a 410, and the id can never be regenerated. It expires
// with the rest of the bucket.
//
// Only for an id whose stored outcome is a success (the caller checks, with
// storedOutcome()): a "removed" outcome counts as proof the id was real, so
// writing one for anything else would hand that proof out for free.
//
// Best effort: returns false (and logs) rather than throwing.
export async function redactOutcome(id) {
  const b = bucket();
  if (!b) return false;
  try {
    await b.file(resultPath(id)).save(
      JSON.stringify({ ok: false, at: Date.now(), status: REMOVED_STATUS, message: REMOVED_MESSAGE, removed: true }),
      resultOpts(TAG_REMOVED)
    );
    return true;
  } catch (err) {
    console.error("[vto] failed to redact stored outcome:", err.message);
    return false;
  }
}

// What result/<id>.json holds, as far as a takedown needs to know:
//   "success"  a finished try-on (its images are in there)
//   "removed"  a try-on already taken down (written only over a success)
//   "legacy-removed"  an untagged "removed" from the older backend, which
//              redacted any id it was sent: never replay it, but it proves
//              nothing about the id
//   "failure"  a generation that failed, or never started
//   "none"     nothing stored
//   "unknown"  the store could not be read
//
// A takedown asks this before writing anything, and only "success" and
// "removed" prove the id was really generated (api/virtual-tryon.js
// takeDownLook()). A failure proves nothing: anyone can have one written for
// any id they like, for free — a POST naming a product image off the allowlist
// is refused with a 400, before any model call, its try-on slot is refunded,
// and putFailure() still records the outcome. Neither does a claim, which is
// why claim/ is not read here at all: a POST without a photo takes one on its
// way to the same 400 (released again, but a rating sent alongside could see
// it). Treating either as proof let one free request make any UUID "real" and
// then tombstone it.
//
// One metadata read: the tag every outcome is written with (OUTCOME_TAG), so
// the payload is never downloaded to answer. An untagged object was written by
// the backend before this one, which did not tag; it is read once and judged
// by its body. Those exist only within the bucket's 1-day lifecycle after this
// code is deployed.
//
// "unknown" is the caller's to weigh; storage trouble is not something a
// caller can cause.
export async function storedOutcome(id) {
  const b = bucket();
  if (!b) return "none";
  let md;
  try {
    [md] = await b.file(resultPath(id)).getMetadata();
  } catch (err) {
    if (err?.code === 404) return "none";
    console.error("[vto] idempotency outcome check failed:", err.message);
    return "unknown";
  }
  const tag = md?.metadata?.[OUTCOME_TAG];
  if (tag === TAG_SUCCESS || tag === TAG_REMOVED || tag === TAG_FAILURE) return tag;
  try {
    const legacy = await getOutcome(id);
    if (!legacy) return "none";
    if (legacy.ok === true) return "success";
    // An untagged "removed" was written by an older backend, which redacted
    // whatever id it was handed, real or not. It still means "never replay
    // this" (callers check for it), but it is no proof that the id was ever
    // generated, so it is reported apart from a tagged "removed".
    return legacy.removed === true ? "legacy-removed" : "failure";
  } catch (err) {
    console.error("[vto] idempotency outcome read failed:", err.message);
    return "unknown";
  }
}

// Release a claim so a later retry can run again. Only called when nothing was
// written to result/ — a finished generation keeps its claim so the record of
// who ran it survives for the lifecycle window.
export async function releaseClaim(id) {
  const b = bucket();
  if (!b) return;
  try {
    await b.file(claimPath(id)).delete({ ignoreNotFound: true });
  } catch (err) {
    console.error("[vto] failed to release claim:", err.message);
  }
}

// Poll for the owner's outcome until it lands or the deadline passes.
// Returns the outcome, or null on timeout so the caller can decide.
export async function waitForOutcome(id, deadlineAt) {
  if (!bucket()) return null;
  while (Date.now() < deadlineAt) {
    const remaining = deadlineAt - Date.now();
    await new Promise((r) => setTimeout(r, Math.min(POLL_INTERVAL_MS, remaining)));
    let outcome = null;
    try {
      outcome = await getOutcome(id);
    } catch (err) {
      console.error("[vto] idempotency poll failed:", err.message);
    }
    if (outcome) return outcome;
  }
  return null;
}

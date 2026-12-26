// Storage for real customer try-ons, and the pool the loading-screen carousel
// draws from.
//
// WHAT IS STORED
// Only the GENERATED result — never the customer's uploaded photo. The upload
// stays in memory for the length of the render and is gone. That is the whole
// privacy posture of this module: a breach here leaks pictures the shopper
// already agreed could be used publicly, not a database of raw selfies.
//
// WHAT IS PUBLISHED
// Everything, by default: VTO_GALLERY_AUTOPUBLISH is the merchant's decision
// and it is on. That means one bad upload reaches the storefront with no gate,
// so two things exist to bound it — the flag itself, which can be flipped
// without a deploy, and hide(), which takes a single look down. A thumbs-down
// from the current storefront also hides it: whatever went wrong there, it is
// not the image to show the next customer. See hide() for when that also
// deletes the objects, and api/virtual-tryon.js handleFeedback() for which
// ratings may hide anything at all.
//
// LAYOUT
//   looks/<lookId>/thumb.webp   320px wide, what the carousel loads
//   looks/<lookId>/full.webp    the result at full size
//   looks/<lookId>/meta.json    product, size, tone, garmentKind, source, createdAt
//   hidden/<lookId>             tombstone; presence means "never serve this".
//                               hide() also deletes the three objects above when
//                               the look is younger than VTO_PURGE_WINDOW_MS.
//   hidden/<generationId>       the same, for a look under the old layout (below);
//                               hide() writes one for a fresh old-layout look, and
//                               for a taken-down id whose look is not stored yet
//                               (an old instance may still be saving it there).
//
// lookId = hex sha256("vto-look:" + generationId) — see lookIdFor(). The
// generationId itself is never written to this bucket in a body, and in a name
// only as a tombstone for a look that has been taken down and whose stored
// result no longer replays (see hide()).
// Looks stored before lookIds existed sit under looks/<generationId>/ (a UUID)
// and were left where they are: listing, tombstones and tools/hide-look.sh
// treat a path segment as an opaque id, so both shapes are served and pulled
// the same way. A shopper's thumbs-down reaches a look stored under a lookId,
// and an old-layout look only while it is still fresh (younger than
// VTO_PURGE_WINDOW_MS) — the ones the old backend stored in its last hour, see
// hide(). Older old-layout looks are tools/hide-look.sh's to pull.
//
// The bucket is world-readable so <img> can load thumbs straight from GCS
// rather than paying a function invocation per thumbnail. meta.json is public
// too, and deliberately carries nothing about the person — product and fit
// only. Nothing here is keyed to a customer, because nothing here knows who
// they are: the function has no account system and stores no identifier.
//
// Disabled by leaving VTO_GALLERY_BUCKET unset, in which case every export is
// an inert no-op and the carousel falls back to the seeded theme assets.
import { createHash } from "node:crypto";
import { Storage } from "@google-cloud/storage";

const BUCKET = (process.env.VTO_GALLERY_BUCKET || "").trim();
const AUTOPUBLISH = (process.env.VTO_GALLERY_AUTOPUBLISH || "false") === "true";
// How long an instance may serve its cached listing before re-listing. The
// carousel does not need to be up to the second, and without this every
// loading screen would cost a bucket listing.
const LIST_CACHE_MS = Number(process.env.VTO_GALLERY_CACHE_MS || 300000);
// A ceiling on the listing, so the cost of building the pool does not grow
// with the bucket forever now that nothing is auto-deleted.
const LIST_MAX = Number(process.env.VTO_GALLERY_LIST_MAX || 400);
// How young a look must be for a shopper's thumbs-down to DELETE it rather than
// only tombstone it. See hide().
const PURGE_WINDOW_MS = Number(process.env.VTO_PURGE_WINDOW_MS || 3600000);
// What "deleted" can and cannot mean. A purge (above, or tools/hide-look.sh
// purge) removes the objects from the bucket, so their URLs answer 404 from
// then on — but a copy already cached keeps being served until its Cache-Control
// runs out: in a shopper's browser, and in Google's edge cache, which GCS uses
// for publicly readable objects unless they are marked private or no-store.
// Looks used to be written "public, max-age=31536000, immutable", which let a
// purged look live on in those caches for a year.
//   thumb.webp  is what the carousel loads, straight from GCS, so it is cached,
//               but briefly: a purged thumbnail can outlive its deletion by at
//               most THUMB_MAX_AGE_S (10 min) in a cache that already held it.
//   full.webp   is loaded by nothing on the storefront (assets/vto.js shows only
//               the URLs /gallery returns, which are thumbnails), so it is not
//               cached anywhere: once deleted, it is gone from its URL.
// Nothing here can reach a copy somebody already saved.
const THUMB_MAX_AGE_S = 600;
const THUMB_CACHE_CONTROL = `public, max-age=${THUMB_MAX_AGE_S}`;
const FULL_CACHE_CONTROL = "no-store";
// A createdAt this far in the future is still "now" (clocks drift); anything
// further is not a timestamp to act on.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

let _bucket = null;
function bucket() {
  if (!BUCKET) return null;
  if (!_bucket) _bucket = new Storage().bucket(BUCKET);
  return _bucket;
}

export function galleryEnabled() {
  return !!BUCKET;
}

export function publicUrl(name) {
  return `https://storage.googleapis.com/${BUCKET}/${name}`;
}

// generationIds come from the client, so they are treated as hostile: only a
// plain UUID is ever turned into a look.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validGenerationId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

// The public name of a look: what its URLs, its tombstone and the listing show.
//
// It used to be the generationId, and the generationId is also the key the
// function replays a finished try-on under — result/<id>.json in the
// idempotency bucket (front AND back, for a day) and the instance resultCache.
// The gallery bucket is world-readable (and, until the IAM fix in
// docs/OPERATIONS.md, listable), so every published look handed out the one value
// that replays the whole result, including the back view that is never
// published at all.
//
// A one-way hash of it instead. Without the generationId nothing can be
// replayed, and nothing can be worked back from the lookId. The prefix is
// domain separation: a lookId is not the sha256 of the bare id, so it can never
// coincide with a digest of the same id made for some other purpose.
// tools/hide-look.sh computes the same value (its `lookid` subcommand), so an
// admin can go from a generationId in a log line to the look.
//
// A lookId is 64 hex characters, which sanitizeGenerationId() would accept as a
// generationId. That is harmless: the storefront mints UUIDs, so no shopper's
// result is ever stored under one (a caller who sends one gets back only what
// it generates itself), and it is not a valid generationId here, so it maps to
// no look and a /feedback naming it takes nothing down.
const LOOK_ID_PREFIX = "vto-look:";
export function lookIdFor(generationId) {
  if (!validGenerationId(generationId)) return null;
  return createHash("sha256").update(LOOK_ID_PREFIX + generationId, "utf8").digest("hex");
}

/**
 * Persist one generated look, under lookIdFor(generationId). Fire-and-forget by
 * design: a storage failure must never cost the shopper the try-on they already
 * waited for and we already paid for, so every path here resolves rather than
 * throwing.
 */
export async function saveLook({ generationId, thumb, full, meta }) {
  const b = bucket();
  const lookId = lookIdFor(generationId);
  if (!b || !AUTOPUBLISH || !lookId) return false;
  // Both ids in the (private) log line: it is how an admin goes from a
  // generationId in vto_feedback to the look's public name, and back.
  const ids = { generationId, lookId };
  try {
    // A tombstone already there means the look was taken down before it was
    // stored — a shopper can rate a render down while this save is still on
    // its way (it is raced against a budget, so the response can go out first).
    // Writing anyway would put a taken-down render back at a public URL.
    if (await isHidden(b, lookId)) {
      console.log(JSON.stringify({ tag: "vto_gallery_save_skipped", ...ids, reason: "hidden" }));
      return false;
    }
    const base = `looks/${lookId}`;
    // resumable:false on all three. save() defaults to a resumable upload,
    // which is two round-trips per object — a POST to open a session and a PUT
    // to fill it. That is the right trade for a large file and the wrong one
    // for a 10KB thumbnail, and this write happens while the shopper is still
    // waiting on their response. Six round-trips become three.
    const opts = (contentType, cacheControl) => ({
      contentType,
      resumable: false,
      metadata: { cacheControl },
    });
    // Not "immutable" for a year any more, although the object at a lookId
    // never changes: a look can be purged, and a cached copy would outlive
    // the purge. See THUMB_CACHE_CONTROL / FULL_CACHE_CONTROL above.
    await Promise.all([
      b.file(`${base}/thumb.webp`).save(thumb, opts("image/webp", THUMB_CACHE_CONTROL)),
      b.file(`${base}/full.webp`).save(full, opts("image/webp", FULL_CACHE_CONTROL)),
      b.file(`${base}/meta.json`).save(JSON.stringify(meta), opts("application/json", "public, max-age=300")),
    ]);
    // ...and again afterwards, because the check above and the writes are not
    // one step. A thumbs-down that lands between them writes its tombstone and
    // finds nothing yet to delete; this is the read that sees that tombstone,
    // so whichever side runs second removes the objects.
    if (await isHidden(b, lookId)) {
      await deleteLookObjects(b, lookId);
      console.log(JSON.stringify({ tag: "vto_gallery_save_skipped", ...ids, reason: "hidden_during_save" }));
      return false;
    }
    console.log(JSON.stringify({ tag: "vto_gallery_saved", ...ids, source: meta.source, product: meta.productTitle }));
    return true;
  } catch (err) {
    console.error("[vto] gallery save failed:", err?.message || err);
    return false;
  }
}

// These take the look's path segment — a lookId for every look stored now, a
// UUID for one stored before lookIds — never a generationId to be hashed; the
// callers above and below decide which.
async function isHidden(b, lookId) {
  const [exists] = await b.file(`hidden/${lookId}`).exists();
  return exists;
}

const LOOK_OBJECTS = ["thumb.webp", "full.webp", "meta.json"];

// Best effort, each one: a missing object is already the outcome we want.
async function deleteLookObjects(b, lookId) {
  const results = await Promise.allSettled(
    LOOK_OBJECTS.map((f) => b.file(`looks/${lookId}/${f}`).delete({ ignoreNotFound: true }))
  );
  const failed = results.filter((r) => r.status === "rejected");
  for (const r of failed) console.error("[vto] gallery delete failed:", r.reason?.message || r.reason);
  return results.length - failed.length;
}

// Whether anything at all is stored under looks/<segment>/ — any of the three
// objects, so a save that landed only partly still counts. One listing call.
// A failure to list answers true: storage trouble is not something a caller
// can cause, and a takedown that cannot tell should still go ahead.
async function lookStored(b, segment) {
  try {
    const [files] = await b.getFiles({ prefix: `looks/${segment}/`, maxResults: 1, autoPaginate: false });
    return files.length > 0;
  } catch (err) {
    console.error("[vto] gallery existence check failed:", err?.message || err);
    return true;
  }
}

// meta.json's createdAt, in ms since the epoch. `present` says a meta.json was
// read at all (an unparseable one is present, with at: null); missing and
// unreadable are both "not present".
async function metaCreatedAt(b, segment) {
  let buf;
  try { [buf] = await b.file(`looks/${segment}/meta.json`).download(); }
  catch { return { present: false, at: null }; }
  let at = null;
  try { at = Date.parse(JSON.parse(buf.toString("utf8"))?.createdAt); } catch { /* unparseable */ }
  return { present: true, at: Number.isFinite(at) ? at : null };
}

// When the look was stored, in ms since the epoch, or null when that cannot be
// established. meta.json's createdAt first (written by saveLook), then the
// thumbnail's own timeCreated, which GCS sets and nobody else can.
async function lookCreatedAt(b, lookId) {
  const meta = await metaCreatedAt(b, lookId);
  if (meta.at !== null) return meta.at;
  try {
    const [md] = await b.file(`looks/${lookId}/thumb.webp`).getMetadata();
    const t = Date.parse(md?.timeCreated);
    if (Number.isFinite(t)) return t;
  } catch { /* no thumbnail either */ }
  return null;
}

function isFresh(ageMs, purgeWithinMs) {
  return ageMs !== null && purgeWithinMs > 0 && ageMs <= purgeWithinMs && ageMs >= -CLOCK_SKEW_MS;
}

/**
 * Take one look out of circulation, and its objects out of the bucket if it is
 * fresh.
 *
 * Takes the generationId the storefront rated. A lookId is not a generationId
 * (lookIdFor() refuses it), so a rating naming one does nothing.
 *
 * WHICH LOOK, IF ANY — decided before anything is written:
 *   1. looks/<lookId>/ holds anything: that look (the normal case).
 *   2. Otherwise looks/<generationId>/meta.json exists with a createdAt inside
 *      `purgeWithinMs`: a look the OLD backend stored, under the old layout,
 *      in the hour before this code was deployed. A shopper rating it down
 *      right after the deploy is rating their own fresh render, so it is
 *      tombstoned (hidden/<generationId>, the name it is listed under) and
 *      purged like any fresh look. Its UUID is public (it is in its URL), so
 *      anyone who saw it could do the same within that hour: the exposure
 *      every fresh look had before lookIds, and it ends an hour after the old
 *      backend stops storing. An old-layout look older than that is never
 *      touched here — tools/hide-look.sh pulls those.
 *   3. Otherwise, only if the caller says the id is real (`known`, decided in
 *      api/virtual-tryon.js takeDownLook(): a try-on this instance generated,
 *      or a SUCCESS (or already removed) outcome in the idempotency bucket —
 *      never a bare claim or a failure, which anyone can have written for any
 *      id; without an idempotency bucket at all, any id): hidden/<lookId>,
 *      with nothing to delete yet. The look's save may still be in flight — it
 *      is raced against a budget, so the try-on can answer first — and
 *      saveLook checks for this tombstone before and after writing.
 *      With `nameGenerationId` also hidden/<generationId>: around the deploy
 *      an instance of the OLD backend may be the one still saving this look,
 *      under looks/<generationId>/, and that is the tombstone it checks (before
 *      and after writing, as saveLook here does) and the name listLooks()
 *      suppresses it by. That puts the generationId in a public name, so the
 *      caller passes it only when the id can no longer replay anything (its
 *      stored result redacted, or none stored): the name then replays a 410.
 *   4. Otherwise nothing is written. Any well-formed UUID passes validation,
 *      and a tombstone for an id with nothing behind it used to be written all
 *      the same: a flood of forged ratings for random UUIDs filled hidden/,
 *      and past VTO_GALLERY_SCAN_MAX entries the listing that hides looks was
 *      cut short — see listLooks().
 *
 * THEN: the tombstone goes first and is kept, so serving stops even if anything
 * below fails, a re-save of the same generationId cannot resurrect it, and
 * there is a record that it was pulled. thumb, full and meta are then DELETED
 * — but only while the look is younger than `purgeWithinMs`
 * (VTO_PURGE_WINDOW_MS, an hour by default). Somebody rating a fresh render
 * down is normally the shopper rating their own face, and a tombstone alone
 * leaves looks/<lookId>/full.webp world-readable at its URL (and listable while
 * the bucket allows anonymous listing — see docs/OPERATIONS.md), so a fresh look
 * is deleted from the bucket. That is as far as deletion reaches: a thumbnail
 * a browser or Google's edge cache already holds can be served for up to
 * THUMB_MAX_AGE_S more (full.webp is never cached), and a copy somebody saved
 * is out of reach. An older look gets the tombstone only, which
 * `tools/hide-look.sh unhide` can reverse: the request carries nothing a script
 * outside a browser cannot forge, and the older storefront could name the
 * wrong look, so an irreversible delete of something that has been public for
 * a while must not be one forged request away. `tools/hide-look.sh purge`
 * remains the admin's way to delete any look outright.
 *
 * @returns {Promise<{hidden: boolean, lookId?: string, tombstone?: string, also?: string, purged?: boolean, ageMs?: number|null}>}
 */
export async function hide(generationId, reason, { purgeWithinMs = PURGE_WINDOW_MS, known = false, nameGenerationId = false } = {}) {
  const b = bucket();
  const lookId = lookIdFor(generationId);
  if (!b || !lookId) return { hidden: false };

  let segment = null;   // the path segment to tombstone, and purge if fresh
  let also = null;      // case 3 only: hidden/<generationId> as well, for an old instance's save
  let layout = null;
  let ageMs = null;
  if (await lookStored(b, lookId)) {
    segment = lookId;
    layout = "lookId";
  } else {
    const old = await metaCreatedAt(b, generationId);
    const oldAge = old.at === null ? null : Date.now() - old.at;
    if (old.present && isFresh(oldAge, purgeWithinMs)) {
      segment = generationId;
      layout = "generationId";
      ageMs = oldAge;
    } else if (!old.present && known) {
      segment = lookId;
      layout = "lookId";
      if (nameGenerationId) also = generationId;
    } else {
      // Case 4, or an old-layout look past the purge window: nothing written.
      console.log(JSON.stringify({
        tag: "vto_gallery_hide_skipped", generationId, lookId, reason,
        why: old.present ? "old_layout_not_fresh" : "no_such_look",
      }));
      return { hidden: false, lookId };
    }
  }

  // The body carries no id at all: the name is the look's segment, and
  // hidden/ is as public as looks/.
  const tombstone = (name) => b.file(`hidden/${name}`).save(JSON.stringify({ reason: reason || "unspecified", at: new Date().toISOString() }), {
    contentType: "application/json",
    // As in saveLook: one round-trip, not two, for a few dozen bytes. This
    // one runs on the feedback path, which fires as the page is being torn
    // down, so the shorter it is the likelier it lands.
    resumable: false,
  });
  try {
    await tombstone(segment);
    _cache = null;   // the pool must stop serving it now, not in five minutes
  } catch (err) {
    console.error("[vto] gallery hide failed:", err?.message || err);
    return { hidden: false, lookId };
  }
  if (also) {
    // Best effort: the lookId tombstone above is the one this backend relies on.
    try { await tombstone(also); }
    catch (err) {
      console.error("[vto] gallery hide (old-layout name) failed:", err?.message || err);
      also = null;
    }
  }

  if (layout === "lookId") {
    // A look whose age cannot be established (no meta.json, no thumbnail —
    // not saved yet, or already gone) is not deleted here; if its save is
    // still in flight, saveLook's own second tombstone check removes what it
    // wrote.
    const createdAt = await lookCreatedAt(b, lookId);
    ageMs = createdAt === null ? null : Date.now() - createdAt;
  }
  const fresh = isFresh(ageMs, purgeWithinMs);
  const deleted = fresh ? await deleteLookObjects(b, segment) : 0;
  console.log(JSON.stringify({ tag: "vto_gallery_hidden", generationId, lookId, layout, reason, purged: fresh, ageMs, deleted, alsoGenerationId: !!also }));
  return { hidden: true, lookId, tombstone: segment, ...(also ? { also } : {}), purged: fresh, ageMs };
}

let _cache = null;   // { at, pool: { looks, verified } }

// How the pool is listed, and why it changed.
//
// It used to be one page of maxResults LIST_MAX*3 (1200) over everything under
// looks/. GCS lists in NAME order, and names here are random UUIDs — so once
// the bucket held more than ~400 looks that page was an arbitrary slice, the
// newest looks were as likely to be missing as present, and the "newest first"
// pool was not. The hidden/ listing had the same one-page cut, at 1000.
//
// Now only thumbnails are listed (matchGlob, so meta.json and full.webp are not
// paid for three times over), only the two fields the pool reads are fetched,
// and both listings are walked page by page up to LIST_SCAN_MAX objects. That
// is one call per thousand looks every VTO_GALLERY_CACHE_MS per instance. Past
// the cap the pool becomes a random subset of the bucket rather than strictly
// the newest — still a fine carousel, and a bounded cost.
//
// The two cuts are not alike. A short thumbnail listing leaves looks out of the
// pool, which is harmless. A short hidden/ listing leaves TOMBSTONES out, and a
// look whose tombstone fell past the cut would be served again — that is how a
// flood of tombstones (any UUID used to get one, see hide()) could re-publish
// looks that had been taken down. So a hidden/ listing that did not reach its
// end is not trusted: the pool is marked unverified, and servableLooks() checks
// hidden/<id> for each look before /gallery serves it.
const LIST_PAGE = Number(process.env.VTO_GALLERY_LIST_PAGE || 1000);
const LIST_SCAN_MAX = Number(process.env.VTO_GALLERY_SCAN_MAX || 5000);

// `complete` only when the listing ran out of pages below the cap. Reaching the
// cap exactly counts as cut short: the extra checks that buys cost little.
async function listAll(b, query, cap) {
  const out = [];
  let q = { ...query, maxResults: LIST_PAGE, autoPaginate: false, fields: "items(name,timeCreated),nextPageToken" };
  while (q && out.length < cap) {
    const [files, next] = await b.getFiles(q);
    out.push(...files);
    q = next || null;
  }
  return { files: out.slice(0, cap), complete: !q && out.length < cap };
}

async function listLooks() {
  const b = bucket();
  if (!b) return { looks: [], verified: true };
  // Two listings rather than one pass: the hidden/ prefix is tiny and lets a
  // tombstone suppress a look without rewriting the look itself.
  const [thumbs, tombstones] = await Promise.all([
    listAll(b, { prefix: "looks/", matchGlob: "looks/*/thumb.webp" }, LIST_SCAN_MAX),
    listAll(b, { prefix: "hidden/" }, LIST_SCAN_MAX),
  ]);
  // The path segment is a lookId (or, for a look stored before lookIds, its
  // generationId), and a tombstone is named by the same segment, so one set
  // covers both shapes: hidden/<generationId> suppresses looks/<generationId>/,
  // including a look an old-backend instance saves after the takedown (hide()
  // case 3 writes that name for it). servableLooks() checks the same names.
  const hidden = new Set(tombstones.files.map((f) => f.name.slice("hidden/".length)));
  if (!tombstones.complete) {
    console.warn(JSON.stringify({ tag: "vto_gallery_hidden_truncated", listed: tombstones.files.length, cap: LIST_SCAN_MAX }));
  }

  const looks = [];
  for (const f of thumbs.files) {
    const m = f.name.match(/^looks\/([^/]+)\/thumb\.webp$/);
    if (!m || hidden.has(m[1])) continue;
    looks.push({
      // The segment, for servableLooks(). Never sent to the client: /gallery
      // returns the url alone.
      id: m[1],
      url: publicUrl(f.name),
      // timeCreated is on the listing already, so ordering costs no extra reads.
      // With `fields` set the SDK hands back the raw listing item rather than
      // a File, so it is read from either shape.
      at: f.metadata?.timeCreated || f.timeCreated || null,
    });
  }
  looks.sort((a, z) => String(z.at).localeCompare(String(a.at)));
  return { looks: looks.slice(0, LIST_MAX), verified: tombstones.complete };
}

/**
 * The pool the carousel draws from, newest first, as { looks, verified }.
 * `verified` is false when the hidden/ listing was cut short, and then a look in
 * `looks` may still be tombstoned: pass what you mean to serve through
 * servableLooks(). Cached per instance: the strip does not need to be up to the
 * second, and a listing on every loading screen would be a listing on every
 * try-on.
 */
export async function galleryPool() {
  // VTO_GALLERY_AUTOPUBLISH=false is the panic switch (tools/hide-look.sh
  // panic), documented as "stop serving ANY stored look, now". It only ever
  // stopped NEW looks being stored: every look already in the bucket carried
  // on being served. Checked here as well, so the switch does what it says.
  if (!AUTOPUBLISH) return { looks: [], verified: true };
  if (!bucket()) return { looks: [], verified: true };
  if (_cache && Date.now() - _cache.at < LIST_CACHE_MS) return _cache.pool;
  try {
    const pool = await listLooks();
    _cache = { at: Date.now(), pool };
    return pool;
  } catch (err) {
    console.error("[vto] gallery list failed:", err?.message || err);
    // Serve a stale pool rather than an empty one — the carousel degrades to
    // the seeded assets otherwise, which is a worse answer than slightly old.
    return _cache?.pool || { looks: [], verified: true };
  }
}

/** The pool's looks alone. See galleryPool() before serving any of them. */
export async function recentLooks() {
  return (await galleryPool()).looks;
}

// How many hidden/<id> checks one /gallery request may spend beyond `limit`
// when the pool is unverified, refilling for looks that turn out hidden.
const VERIFY_EXTRA = 12;

/**
 * Up to `limit` of `candidates` (looks from galleryPool(), in the order they
 * would be shown) that are safe to serve. When the pool is verified that is
 * simply the first `limit`. When it is not, each candidate's hidden/<id> is
 * checked (in parallel, a batch at a time, at most limit + VERIFY_EXTRA checks)
 * and a look is served only when its tombstone is known to be absent: a check
 * that fails counts as hidden. /gallery serves at most 24 looks, so this costs
 * a handful of metadata reads on a listing that is already past its cap.
 */
export async function servableLooks(candidates, limit, { verified = false } = {}) {
  if (verified) return candidates.slice(0, limit);
  const b = bucket();
  if (!b) return [];
  const out = [];
  const maxChecks = limit + VERIFY_EXTRA;
  let next = 0;
  while (out.length < limit && next < candidates.length && next < maxChecks) {
    const batch = candidates.slice(next, next + Math.min(limit - out.length, maxChecks - next));
    next += batch.length;
    const hidden = await Promise.all(batch.map((l) => isHidden(b, l.id).catch(() => true)));
    batch.forEach((l, i) => { if (!hidden[i]) out.push(l); });
  }
  return out;
}

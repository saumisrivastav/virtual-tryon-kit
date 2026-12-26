// In-memory rate limiter for the VTO Cloud Function.
//
// Per-identity sliding window: 8 calls/hour + 30 calls/day, keyed on
// sha256(client network) — see clientIp() and networkKey(). State lives in the
// running Cloud Function instance's memory. /feedback has a separate window of
// its own (checkFeedbackLimit below) on the same key.
//
// NOT the user-agent. It used to be sha256(ip + "|" + user-agent), and the
// caller writes the User-Agent: rotating it per request handed out a fresh
// bucket every time, which made the only spend guard on this endpoint optional.
//
// The cost of keying on the address alone is that everybody behind one public
// IPv4 address shares one bucket — a household, an office, and above all a
// mobile carrier's NAT. Indian mobile networks put many subscribers behind each
// public IPv4 address (carrier-grade NAT), so on 4G two strangers can draw on
// the same allowance. That is why the defaults moved from 5/20 to 8/30: enough
// headroom that a few shoppers sharing an address rarely meet the limit, still
// a hard ceiling on what one address can spend. A shopper on IPv6 keys on
// their own /64 and shares with nobody. deploy.sh passes both
// numbers explicitly, so changing them is a deploy-time decision visible in
// the diff, not a code change. Going back to keying on the User-Agent to
// "split" a NAT is not an option: that is the bypass described above.
//
// This only holds if the LAST X-Forwarded-For entry is the client — see
// clientIp(). vto_request logs xffHops; after any deploy, confirm it reads 1
// for ordinary traffic (docs/OPERATIONS.md has the query). If it reads 2, every
// shopper is sharing ONE bucket keyed on a proxy's address.
//
// Important caveats:
//  • Cloud Functions Gen2 can scale to multiple instances. Rate limits are
//    enforced PER INSTANCE, not globally. A determined attacker hitting
//    different instances could get the limit × instance_count calls per hour.
//    This is acceptable as a baseline because we also set --max-instances on
//    the deployed function to bound the absolute damage.
//  • On cold start the map is empty — occasional burst tolerance.
//  • For stricter global enforcement, use Cloud Armor at the LB level.
//
// This module has no external dependencies and is safe on every cold start.

import crypto from "node:crypto";

const HOURLY_LIMIT = Number(process.env.VTO_HOURLY_LIMIT || 8);
const DAILY_LIMIT  = Number(process.env.VTO_DAILY_LIMIT  || 30);
// Ratings per address per hour. A thumbs-down from the current storefront takes
// a look out of the public carousel, and /feedback has no other gate an attacker
// cannot forge (the Origin header is a browser rule, not an authenticator), so
// without this one script could tombstone the whole carousel. 30 is far past
// what real shoppers on one address produce: each rates a look once or twice,
// and try-ons themselves are capped at HOURLY_LIMIT per address.
const FEEDBACK_HOURLY_LIMIT = Number(process.env.VTO_FEEDBACK_HOURLY_LIMIT || 30);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS  = 24 * HOUR_MS;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000; // sweep stale entries every 10 min

// identityHash → number[] of call timestamps (ms since epoch)
const requestLog = new Map();
// The same, for /feedback. A separate map so ratings and try-ons never draw on
// each other's allowance.
const feedbackLog = new Map();
let lastSweepAt = Date.now();

// The caller's real address.
//
// NOT req.ip. The functions framework runs Express with `trust proxy` enabled,
// which trusts every hop in X-Forwarded-For and therefore reports the LEFTMOST
// entry — a value the caller writes themselves. Anyone sending a different
// X-Forwarded-For on each request gets a fresh rate-limit bucket every time,
// which on a public endpoint that pays for image generation means no limit at
// all. Verified against the framework rather than assumed: with
// `X-Forwarded-For: 1.2.3.4, 9.9.9.9`, req.ip is "1.2.3.4".
//
// Google's front end APPENDS the connecting address, so on Cloud Run the last
// entry is the one we did not let the caller write. Spoofed values shift left
// and are ignored.
//
// If this function is ever placed behind an additional proxy of our own, the
// trusted entry stops being the last one and this has to move with it.
//
// The header is read directly rather than through req.ips, so the answer does
// not depend on the framework keeping `trust proxy` on: with it off, req.ips is
// empty and every caller would collapse onto Google's front-end address.
// Several X-Forwarded-For headers arrive joined by commas, so the last entry is
// still the one appended last.
function clientIp(req) {
  const raw = req.headers?.["x-forwarded-for"];
  const chain = String(Array.isArray(raw) ? raw.join(",") : raw || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (chain.length) return chain[chain.length - 1];
  // No X-Forwarded-For at all: direct connection, local dev, or a probe.
  return req.socket?.remoteAddress || req.ip || "unknown";
}

// One bucket per subscriber, not per address. An IPv4 address is the unit a
// subscriber holds; an IPv6 subscriber is handed a whole /64 and may use any of
// its 2^64 addresses (privacy extensions rotate them on their own), so keying
// on the full address would be the user-agent bypass over again. IPv4-mapped
// IPv6 ("::ffff:1.2.3.4") is folded back to the IPv4 it is.
function networkKey(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const v4 = s.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  if (!s.includes(":")) return s || "unknown";
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = s.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

function identityHash(req) {
  return crypto.createHash("sha256").update(networkKey(clientIp(req))).digest("hex").slice(0, 32);
}

function sweepIfDue(now) {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  for (const [log, windowMs] of [[requestLog, DAY_MS], [feedbackLog, HOUR_MS]]) {
    const cutoff = now - windowMs;
    for (const [key, times] of log.entries()) {
      const kept = times.filter((t) => t > cutoff);
      if (kept.length === 0) log.delete(key);
      else if (kept.length !== times.length) log.set(key, kept);
    }
  }
}

/**
 * Check and record a request against the rate limits.
 *
 * @returns {Promise<{allowed: boolean, reason?: string, retryAfterSec?: number}>}
 */
export async function checkRateLimit(req) {
  const now = Date.now();
  sweepIfDue(now);

  const id = identityHash(req);
  const times = (requestLog.get(id) || []).filter((t) => t > now - DAY_MS);
  const lastHour = times.filter((t) => t > now - HOUR_MS);

  if (lastHour.length >= HOURLY_LIMIT) {
    return {
      allowed: false,
      reason: `You've used ${HOURLY_LIMIT} try-ons this hour. Please try again in an hour.`,
      retryAfterSec: Math.ceil((Math.min(...lastHour) + HOUR_MS - now) / 1000),
    };
  }
  if (times.length >= DAILY_LIMIT) {
    return {
      allowed: false,
      reason: `You've used ${DAILY_LIMIT} try-ons today. Please try again tomorrow.`,
      retryAfterSec: Math.ceil((Math.min(...times) + DAY_MS - now) / 1000),
    };
  }

  times.push(now);
  requestLog.set(id, times);
  return { allowed: true };
}

/**
 * Check and record one rating against the /feedback window.
 *
 * Same identity as checkRateLimit() — the client network, never the
 * User-Agent — so neither rotating the UA nor spoofing leading
 * X-Forwarded-For entries buys a fresh allowance.
 *
 * @returns {Promise<{allowed: boolean, retryAfterSec?: number}>}
 */
export async function checkFeedbackLimit(req) {
  const now = Date.now();
  sweepIfDue(now);

  const id = identityHash(req);
  const times = (feedbackLog.get(id) || []).filter((t) => t > now - HOUR_MS);
  if (times.length >= FEEDBACK_HOURLY_LIMIT) {
    feedbackLog.set(id, times);
    return { allowed: false, retryAfterSec: Math.ceil((Math.min(...times) + HOUR_MS - now) / 1000) };
  }
  times.push(now);
  feedbackLog.set(id, times);
  return { allowed: true };
}

/**
 * Give a slot back.
 *
 * checkRateLimit() records the attempt the moment it is allowed — before the
 * photo is decoded, before a product image is fetched, before any model call.
 * That ordering is right (it is what stops a flood from being admitted), but it
 * means a shopper who hits a failure that was never their doing still loses one
 * of their five hourly try-ons. Today that happened for real: a Shopify CDN
 * blackout returned "This product's images couldn't be loaded", and the slot
 * was gone anyway.
 *
 * Deliberately narrow. Only the caller knows whether a model call was billed,
 * and a refund after a billed generation would hand out a free retry that costs
 * us twice — so this refunds nothing on its own judgement, and the handler only
 * calls it for failures that happen strictly before the first model call.
 *
 * Removes the most recent timestamp for this identity, which is the one
 * checkRateLimit just pushed.
 *
 * @returns {Promise<boolean>} true if a slot was actually returned
 */
export async function refundRateLimit(req) {
  const id = identityHash(req);
  const times = requestLog.get(id);
  if (!times || !times.length) return false;
  times.pop();
  if (times.length) requestLog.set(id, times);
  else requestLog.delete(id);
  return true;
}

/**
 * Record post-success model calls so spend has a signal in the logs.
 *
 * Per-instance only — this is NOT a global counter and must not be used as a
 * billing guard. It exists so `tag:"vto_cost"` can be graphed in Cloud Logging
 * and cross-checked against the Google AI Studio dashboard. For a real global
 * cap, move this to Firestore and check it before dispatching to the model.
 */
let costWindowStart = Date.now();
let costCallsInWindow = 0;

export async function recordCost(callCount = 2) {
  const now = Date.now();
  if (now - costWindowStart > DAY_MS) {
    costWindowStart = now;
    costCallsInWindow = 0;
  }
  costCallsInWindow += callCount;
  console.log(JSON.stringify({
    tag: "vto_cost",
    modelCalls: callCount,
    instanceCallsToday: costCallsInWindow,
  }));
}

#!/usr/bin/env bash
#
# Pull one look out of the carousel, or list what is in it.
#
# The carousel auto-publishes every successful try-on, so this is the takedown
# path. Every takedown writes a tombstone under hidden/<look>, so a re-save of
# the same look cannot resurrect the image, and so there is a record that it
# was pulled.
#
#   ./tools/hide-look.sh list [n]          # newest n looks, with their URLs
#   ./tools/hide-look.sh hide <look> [why] # stop serving it; objects kept (reversible)
#   ./tools/hide-look.sh unhide <look>     # put a HIDDEN look back
#   ./tools/hide-look.sh purge <look>      # take down AND delete the objects
#   ./tools/hide-look.sh lookid <genId>    # the lookId a generationId is stored under
#   ./tools/hide-look.sh panic             # stop serving the carousel entirely
#
# <look> is the id `list` prints, which comes in two shapes:
#   - a lookId, 64 hex characters: every look stored since looks are named by
#     lookId = hex sha256("vto-look:" + generationId). The generationId
#     replays the whole stored try-on (front and back), so it is never written
#     to this public bucket; lib/gallery-store.js lookIdFor() is the other copy
#     of that rule.
#   - a UUID: a look stored before that, under its generationId. Those stayed
#     where they were.
# hide, unhide and purge also take the generationId of a newer look — the id in
# a vto_feedback or vto_gallery_saved log line — and translate it (printing the
# lookId they act on). A UUID is taken as an old look's own id when a look is
# stored under it, or when nothing is stored under either name but its
# tombstone is (an old look already purged); otherwise it is a generationId and
# is translated. So a generationId is never written into the bucket by this tool.
#
# A shopper's thumbs-down (from the storefront that sends fbv: 2; older ones
# never take anything down) runs lib/gallery-store.js hide() on the lookId of
# the rated generationId:
#   - look younger than VTO_PURGE_WINDOW_MS (1 h): a `purge` — tombstone, then
#     thumb.webp, full.webp and meta.json deleted. Nothing to unhide.
#   - older look: a `hide` — tombstone only, objects kept, so `unhide` puts it
#     back. A rating can be forged outside a browser, so an old public look is
#     never deleted on one; `purge` here is how an admin deletes it outright.
#   - a rating naming an id nothing was generated under writes nothing.
#   - a real id whose look is not stored yet: hidden/<lookId>, and also
#     hidden/<generationId> for an old-backend instance that may still be
#     saving it under the old layout (that id then replays only a 410).
#   A look stored under its UUID (before lookIds) is reached by a rating only
#   while it is fresh — the old backend's last hour before the deploy — and is
#   then tombstoned under that UUID and purged. For any older one, this tool is
#   the only way to pull it.
# A tombstone alone leaves the image world-readable at its URL; use `hide` only
# when the image may need to come back.
#
# Deleted means deleted from the bucket, so its URL answers 404. A copy a
# browser or Google's edge cache already holds can still be shown until its
# Cache-Control runs out: 10 minutes for a thumbnail, never for full.webp (it is
# no-store) — but up to a year for looks stored before that header changed (see
# docs/OPERATIONS.md for rewriting their header). A saved copy is beyond reach.
#
# A tombstone takes effect within VTO_GALLERY_CACHE_MS (5 min default) on
# instances that have already cached the listing. `panic` is immediate, because
# it redeploys the flag.

set -euo pipefail
BUCKET="${VTO_GALLERY_BUCKET:?Set VTO_GALLERY_BUCKET}"
PROJECT="${PROJECT:?Set PROJECT}"
REGION="asia-south1"
FUNCTION="virtual-tryon"

LOOKID_RE='^[0-9a-f]{64}$'
UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | cut -d' ' -f1
  else shasum -a 256 | cut -d' ' -f1; fi
}

# Same string, same hash as lookIdFor() in lib/gallery-store.js. No newline.
lookid_of() { printf '%s' "vto-look:$1" | sha256_hex; }

# The path segment a look lives under, from whatever id the admin has.
resolve_look() {
  local id="$1"
  if [[ "$id" =~ $LOOKID_RE ]]; then echo "$id"; return 0; fi
  if [[ ! "$id" =~ $UUID_RE ]]; then
    echo "not a look id: '$id' — use an id from 'list' (64 hex) or a generationId (UUID)" >&2
    return 1
  fi
  # An old look stored under its own UUID. Its id is public already, so acting
  # on it reveals nothing.
  if gcloud storage ls "gs://$BUCKET/looks/$id/" >/dev/null 2>&1; then
    echo "$id"
    return 0
  fi
  local lid
  lid="$(lookid_of "$id")"
  # A newer look, stored under the lookId of this generationId. Checked before
  # hidden/<UUID> below: a shopper's takedown can write hidden/<generationId>
  # too (for an old-backend instance still saving under the old layout), and
  # that tombstone must not divert this tool from the look that is stored.
  if gcloud storage ls "gs://$BUCKET/looks/$lid/" >/dev/null 2>&1; then
    echo "  generationId $id -> lookId $lid" >&2
    echo "$lid"
    return 0
  fi
  # Nothing stored under either name: the tombstone of an old look already
  # purged, found by its UUID.
  if gcloud storage ls "gs://$BUCKET/hidden/$id" >/dev/null 2>&1; then
    echo "$id"
    return 0
  fi
  echo "  generationId $id -> lookId $lid" >&2
  echo "$lid"
}

cmd="${1:-list}"

case "$cmd" in
  list)
    n="${2:-20}"
    echo "==> newest $n looks in gs://$BUCKET"
    gcloud storage ls -l "gs://$BUCKET/looks/**/thumb.webp" 2>/dev/null \
      | grep thumb.webp | sort -k2 -r | head -n "$n" \
      | while read -r _size when path; do
          id="$(echo "$path" | sed -E 's#.*/looks/([^/]+)/thumb\.webp#\1#')"
          hidden=""
          gcloud storage ls "gs://$BUCKET/hidden/$id" >/dev/null 2>&1 && hidden="  [HIDDEN]"
          old=""
          [[ "$id" =~ $UUID_RE ]] && old="  (stored before lookIds)"
          echo "  $when  $id$hidden$old"
          echo "      https://storage.googleapis.com/$BUCKET/looks/$id/thumb.webp"
        done
    ;;

  lookid)
    gid="${2:?usage: hide-look.sh lookid <generation-id>}"
    [[ "$gid" =~ $UUID_RE ]] || { echo "not a generationId (UUID): '$gid'" >&2; exit 1; }
    lookid_of "$gid"
    ;;

  hide)
    raw="${2:?usage: hide-look.sh hide <look-id|generation-id> [reason]}"
    why="${3:-manual takedown}"
    id="$(resolve_look "$raw")"
    printf '{"reason":"%s","at":"%s"}' "$why" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      | gcloud storage cp - "gs://$BUCKET/hidden/$id" --content-type=application/json
    echo "hidden: $id ($why)"
    echo "Takes effect within VTO_GALLERY_CACHE_MS on instances that already cached the pool."
    ;;

  unhide)
    raw="${2:?usage: hide-look.sh unhide <look-id|generation-id>}"
    id="$(resolve_look "$raw")"
    # A purged look — including a shopper's thumbs-down within the purge window
    # — has no objects left to serve, so lifting its tombstone brings nothing
    # back and only removes the record that it was pulled. Refuse rather than
    # pretend. A thumbs-down on an older look kept its objects and unhides.
    if ! gcloud storage ls "gs://$BUCKET/looks/$id/thumb.webp" >/dev/null 2>&1; then
      echo "looks/$id has no thumbnail — it was purged (or rated down while fresh)." >&2
      echo "Nothing to restore; the tombstone is left in place." >&2
      exit 1
    fi
    gcloud storage rm "gs://$BUCKET/hidden/$id"
    echo "unhidden: $id"
    ;;

  purge)
    # For the case where a tombstone is not enough — the image itself has to be
    # gone, not merely unserved. The tombstone is written FIRST and kept, so
    # nothing can re-publish the look afterwards, and serving stops even if the
    # delete fails. Same order and same three objects as hide() in
    # lib/gallery-store.js runs for a fresh look; this one ignores age.
    raw="${2:?usage: hide-look.sh purge <look-id|generation-id>}"
    id="$(resolve_look "$raw")"
    printf '{"reason":"purged","at":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      | gcloud storage cp - "gs://$BUCKET/hidden/$id" --content-type=application/json
    gcloud storage rm -r "gs://$BUCKET/looks/$id" 2>/dev/null || echo "  (no objects under looks/$id)"
    echo "purged: $id — objects deleted from the bucket, tombstone kept so it cannot be re-published"
    echo "  (a copy already cached by a browser or edge cache can outlive this; see the header)"
    ;;

  panic)
    # Stops the carousel serving ANY stored look, immediately, without a code
    # deploy — old-layout and lookId looks alike, since it stops the listing.
    # Try-ons keep working; they are simply no longer stored or shown. The
    # seeded theme assets keep the strip populated.
    echo "==> setting VTO_GALLERY_AUTOPUBLISH=false on $FUNCTION"
    gcloud functions deploy "$FUNCTION" --gen2 --project="$PROJECT" --region="$REGION" \
      --update-env-vars=VTO_GALLERY_AUTOPUBLISH=false \
      --format='value(serviceConfig.revision)' --quiet
    echo "Carousel now serves only the seeded theme assets."
    echo "Undo with: --update-env-vars=VTO_GALLERY_AUTOPUBLISH=true"
    ;;

  *)
    # The header above, up to `set -euo pipefail`.
    awk 'NR > 1 && /^set -euo pipefail/ { exit } NR > 1 { print }' "$0"
    exit 1
    ;;
esac

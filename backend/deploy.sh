#!/usr/bin/env bash
#
# Deploy the virtual try-on Cloud Function.
#
# Usage — pick ONE way of reaching Gemini:
#
#   A. Application Default Credentials (preferred, no secret at all)
#      export VTO_GCP_PROJECT='my-gcp-project'   # the project billed for Gemini
#      export SHOP_DOMAIN='your-store.myshopify.com'
#
#      The function signs its own requests with its attached service account.
#      Nothing to leak, nothing to rotate, and it survives an org policy that
#      disallows API keys. The service account needs roles/aiplatform.user on
#      VTO_GCP_PROJECT, that project needs aiplatform.googleapis.com enabled
#      and a billing account, and VTO_GCP_PROJECT may differ from PROJECT (the
#      project the function is deployed INTO) — the grant is then cross-project.
#
#   B. An AI Studio API key (the revert)
#      export GEMINI_API_KEY='AIza...'
#      export SHOP_DOMAIN='your-store.myshopify.com'
#
#   Optional either way:
#      export OPENAI_API_KEY='sk-proj-...'    # cross-provider fallback
#
#   ./deploy.sh                # deploy, then smoke-test
#   ./deploy.sh --verify-only  # skip deploy, just smoke-test what is live
#
# Secrets are read from the environment and written to a mode-600 temp file
# that is removed on exit. Nothing secret is ever written into the repo.

set -euo pipefail

REGION="${REGION:-asia-south1}"
FUNCTION="virtual-tryon"
# Pinned explicitly: `gcloud functions deploy` otherwise targets whatever
# project happens to be active, which need not be the one in URL below — that
# silently deploys this function into an unrelated project. Override with
# PROJECT=... only if you also update assets/vto.js and layout/theme.liquid,
# which hard-code this same host.
PROJECT="${PROJECT:?Set PROJECT to the GCP project the function is deployed into}"
URL="https://${REGION}-${PROJECT}.cloudfunctions.net/${FUNCTION}"
ALLOWED_ORIGINS="${ALLOWED_ORIGINS:?Set ALLOWED_ORIGINS, e.g. https://example-store.com,https://www.example-store.com}"
# The smoke test sends requests as the first allowed origin.
ORIGIN="${ALLOWED_ORIGINS%%,*}"

VERIFY_ONLY=0
[[ "${1:-}" == "--verify-only" ]] && VERIFY_ONLY=1

# ── Deploy ──────────────────────────────────────────────────
if [[ $VERIFY_ONLY -eq 0 ]]; then
  : "${SHOP_DOMAIN:?Set SHOP_DOMAIN before running (export SHOP_DOMAIN=your-store.myshopify.com)}"

  # Exactly one Gemini auth mode. Both set is refused rather than silently
  # preferred: the app picks ADC whenever VTO_GCP_PROJECT is set, so a deploy
  # carrying both would ship a live key that nothing reads — a secret sitting
  # in the function's environment for no reason, which is the worst of both.
  if [[ -n "${VTO_GCP_PROJECT:-}" && -n "${GEMINI_API_KEY:-}" ]]; then
    echo "Set VTO_GCP_PROJECT (ADC) or GEMINI_API_KEY, not both." >&2
    echo "ADC wins at runtime, so the key would be deployed and never used." >&2
    exit 1
  fi
  if [[ -z "${VTO_GCP_PROJECT:-}" && -z "${GEMINI_API_KEY:-}" ]]; then
    echo "Set VTO_GCP_PROJECT for Application Default Credentials (preferred)," >&2
    echo "or GEMINI_API_KEY for an AI Studio key. See the usage block above." >&2
    exit 1
  fi

  # Google AI Studio issues two key formats: the long-standing "AIza..." and the
  # newer "AQ.Ab8..." . Both are valid for the Gemini API, so accepting only the
  # first would reject a perfectly good key and send whoever hit it hunting for
  # a problem that is not there.
  if [[ -n "${GEMINI_API_KEY:-}" && "$GEMINI_API_KEY" != AIza* && "$GEMINI_API_KEY" != AQ.* ]]; then
    echo "GEMINI_API_KEY does not look like a Google AI Studio key (expected AIza... or AQ....). Aborting." >&2
    exit 1
  fi

  # The fallback is optional. If a key is given it has to be a real one — a
  # malformed key would sit there looking like cover and fail at the worst
  # possible moment, which is when Gemini is already down.
  if [[ -n "${OPENAI_API_KEY:-}" && "$OPENAI_API_KEY" != sk-* ]]; then
    echo "OPENAI_API_KEY does not look like an OpenAI key. Aborting." >&2
    exit 1
  fi
  if [[ -z "${OPENAI_API_KEY:-}" ]]; then
    echo "  NOTE: no OPENAI_API_KEY — deploying with Gemini only, no cross-provider fallback."
  fi

  # Preview origins are not scoped to the shop, so any *.shopifypreview.com page
  # can spend the Gemini budget while this is on. Fine while QA-ing a theme,
  # never right for a live storefront — so it is OFF unless asked for. It used
  # to default to true here, which meant a hand-run deploy quietly opened the
  # live function to every Shopify preview on the internet (CI already pinned
  # it false). Previewing a theme from the admin on example-store.com itself
  # (?preview_theme_id=...) is the storefront's own origin and works either way;
  # only shared <token>.shopifypreview.com links need the opt-in.
  if [[ "${VTO_ALLOW_SHOPIFY_PREVIEW:-false}" == "true" ]]; then
    echo "  WARNING: VTO_ALLOW_SHOPIFY_PREVIEW=true — theme preview origins are accepted."
    echo "           Redeploy without it (the default is false) once preview QA is done."
  fi

  # Fail here rather than half-way through a deploy against the wrong identity.
  #
  # The reason is printed rather than swallowed. This used to send stderr to
  # /dev/null, so every distinct cause — wrong account, missing
  # resourcemanager.projects.get, Cloud Resource Manager API disabled, a
  # federated credential with no quota project — produced the same four words
  # and a guessing game. Under CI, where nobody can re-run it by hand with the
  # redirect removed, that is the difference between a one-line fix and an
  # afternoon.
  if ! PROJECT_CHECK="$(gcloud projects describe "$PROJECT" --format='value(projectId)' 2>&1)"; then
    echo "Cannot reach project $PROJECT as $(gcloud config get-value account 2>/dev/null)." >&2
    echo "--- gcloud said ---" >&2
    echo "$PROJECT_CHECK" >&2
    echo "-------------------" >&2
    echo "Switch with: gcloud config set account <account>  (or export CLOUDSDK_CORE_ACCOUNT=...)" >&2
    exit 1
  fi

  ENV_FILE="$(mktemp)"
  chmod 600 "$ENV_FILE"
  trap 'rm -f "$ENV_FILE"' EXIT

  # The idempotency claim must outlive the function's --timeout (see the timeout
  # note further down). Derived from it rather than fixed, so raising
  # VTO_FUNCTION_TIMEOUT cannot quietly leave the claim window below it:
  # 240s -> 250000ms.
  CLAIM_STALE_DEFAULT=$(( (${VTO_FUNCTION_TIMEOUT:-240} + 10) * 1000 ))

  # Rate limits, passed explicitly so the live numbers are whatever this file
  # says rather than whatever a code default happens to be. They key on the
  # shopper's public address alone (lib/rate-limit.js says why the User-Agent
  # cannot be part of it), so every shopper behind one carrier-grade NAT shares
  # them — hence 8/hour and 30/day rather than the old 5 and 20. Raise them here
  # if NAT'd shoppers report hitting the limit; never key on anything the
  # caller writes. VTO_FEEDBACK_HOURLY_LIMIT bounds ratings per address, which
  # is what stops one script tombstoning the carousel. The limits assume the
  # last X-Forwarded-For entry is the client: after deploying, check that
  # vto_request logs xffHops = 1 (docs/OPERATIONS.md has the query).
  #
  # VTO_PURGE_WINDOW_MS: a thumbs-down DELETES a look only while it is younger
  # than this (1 h); an older one is only tombstoned, which
  # tools/hide-look.sh unhide can reverse. Deleted from the bucket: a thumbnail
  # a cache already holds can be shown for up to 10 min more (THUMB_MAX_AGE_S,
  # next to this default in lib/gallery-store.js); full.webp is never cached.

  # A YAML file avoids the comma collision in ALLOWED_ORIGINS that
  # --set-env-vars suffers from.
  cat > "$ENV_FILE" <<YAML
GEMINI_API_KEY: '${GEMINI_API_KEY:-}'
VTO_GCP_PROJECT: '${VTO_GCP_PROJECT:-}'
VTO_GCP_LOCATION: '${VTO_GCP_LOCATION:-global}'
OPENAI_API_KEY: '${OPENAI_API_KEY:-}'
VTO_OPENAI_FALLBACK: '${VTO_OPENAI_FALLBACK:-true}'
VTO_OPENAI_MODEL: '${VTO_OPENAI_MODEL:-gpt-image-2.5-flare}'
VTO_OPENAI_SIZE: '${VTO_OPENAI_SIZE:-768x1024}'
VTO_OPENAI_QUALITY: '${VTO_OPENAI_QUALITY:-medium}'
VTO_OPENAI_MODERATION: '${VTO_OPENAI_MODERATION:-low}'
VTO_BRAND_NAME: '${VTO_BRAND_NAME:-}'
ALLOWED_ORIGINS: '${ALLOWED_ORIGINS}'
SHOP_DOMAIN: '${SHOP_DOMAIN}'
VTO_ALLOW_SHOPIFY_PREVIEW: '${VTO_ALLOW_SHOPIFY_PREVIEW:-false}'
VTO_HOURLY_LIMIT: '${VTO_HOURLY_LIMIT:-8}'
VTO_DAILY_LIMIT: '${VTO_DAILY_LIMIT:-30}'
VTO_FEEDBACK_HOURLY_LIMIT: '${VTO_FEEDBACK_HOURLY_LIMIT:-30}'
VTO_MODEL: '${VTO_MODEL:-gemini-3.1-flash-image}'
VTO_FALLBACK_MODEL: '${VTO_FALLBACK_MODEL:-gemini-2.5-flash-image}'
VTO_ASPECT_RATIO: '${VTO_ASPECT_RATIO:-3:4}'
VTO_IMAGE_SIZE: '${VTO_IMAGE_SIZE:-1K}'
VTO_THINKING_LEVEL: '${VTO_THINKING_LEVEL:-MINIMAL}'
VTO_OUTPUT_FORMAT: '${VTO_OUTPUT_FORMAT:-webp}'
VTO_OUTPUT_COMPRESSION: '${VTO_OUTPUT_COMPRESSION:-90}'
VTO_IDEM_BUCKET: '${VTO_IDEM_BUCKET:?Set VTO_IDEM_BUCKET (see docs/OPERATIONS.md)}'
VTO_GALLERY_BUCKET: '${VTO_GALLERY_BUCKET:-}'
VTO_GALLERY_AUTOPUBLISH: '${VTO_GALLERY_AUTOPUBLISH:-false}'
VTO_PURGE_WINDOW_MS: '${VTO_PURGE_WINDOW_MS:-3600000}'
VTO_BUDGET_MS: '${VTO_BUDGET_MS:-210000}'
VTO_CALL_TIMEOUT_MS: '${VTO_CALL_TIMEOUT_MS:-150000}'
VTO_CLAIM_STALE_MS: '${VTO_CLAIM_STALE_MS:-$CLAIM_STALE_DEFAULT}'
YAML

  # Named separately rather than inlined: a ${VAR:+x}${VAR:-y} pair inlined in the
  # echo prints the KEY ITSELF when the key is set, straight into the terminal
  # and into any CI log capturing this script.
  if [[ -n "${OPENAI_API_KEY:-}" ]]; then
    FALLBACK_DESC="${VTO_OPENAI_MODEL:-gpt-image-2.5-flare}"
  else
    FALLBACK_DESC="none"
  fi
  # Same reason as FALLBACK_DESC above: built as a name, never as an inline
  # expansion of the secret itself.
  if [[ -n "${VTO_GCP_PROJECT:-}" ]]; then
    AUTH_DESC="ADC as ${VTO_GCP_PROJECT} @ ${VTO_GCP_LOCATION:-global}"
  else
    AUTH_DESC="AI Studio API key"
  fi
  echo "==> Deploying ${FUNCTION} to ${REGION} (auth=${AUTH_DESC}, primary=${VTO_MODEL:-gemini-3.1-flash-image}, thinking=${VTO_THINKING_LEVEL:-MINIMAL}, fallback=${FALLBACK_DESC})"

  # Four timeouts must move together and keep this ordering:
  #   VTO_CALL_TIMEOUT_MS (150s) < VTO_BUDGET_MS (210s) < --timeout (240s)
  #   assets/vto.js REQUEST_TIMEOUT_MS (230s) sits just under --timeout so the
  #   shopper gets the server's real error, not a client-side abort.
  # And one sits ABOVE them all: VTO_CLAIM_STALE_MS (250s) must outlast
  # --timeout, or a slow but healthy generation's idempotency claim is judged
  # abandoned and a second instance bills the same try-on again.
  # All four are now set explicitly above rather than relying on code defaults,
  # so raising one without the others is visible in the diff.
  #
  # The sizing was measured against gpt-image-2 (front 46-53s, back 50-79s) and
  # is deliberately carried over unchanged for gemini-3.1-flash-image, which
  # should be faster but has not been measured here yet. Tighten it only once
  # the vto_generation durationMs figures come back from production.
  # --format is not cosmetic. Without it `gcloud functions deploy` prints the
  # whole function description on success, environmentVariables included, so
  # BOTH API keys land in the terminal and in any log capturing this script.
  # The env file is mode-600 for exactly this reason; printing them afterwards
  # would give that away.
  gcloud functions deploy "$FUNCTION" \
    --gen2 \
    --project="$PROJECT" \
    --runtime=nodejs22 \
    --region="$REGION" \
    --source=. \
    --entry-point=virtualTryOn \
    --trigger-http \
    --allow-unauthenticated \
    --timeout="${VTO_FUNCTION_TIMEOUT:-240}s" \
    --max-instances="${VTO_MAX_INSTANCES:-10}" \
    --concurrency="${VTO_CONCURRENCY:-8}" \
    --memory="${VTO_MEMORY:-1Gi}" \
    --cpu="${VTO_CPU:-1}" \
    --env-vars-file="$ENV_FILE" \
    --format='value(serviceConfig.revision,state)' \
    --quiet

  # Knobs from the OpenAI-only build that nothing reads any more. OPENAI_API_KEY
  # is NOT among them now: it is the cross-provider fallback's credential and is
  # set from the environment above.
  gcloud functions deploy "$FUNCTION" --gen2 --project="$PROJECT" --region="$REGION" \
    --remove-env-vars=VTO_QUALITY,VTO_MODERATION \
    --format='value(serviceConfig.revision)' --quiet >/dev/null 2>&1 \
    || echo "    (nothing left over from the OpenAI build to remove — fine)"

  echo "==> Deployed. Revision:"
  gcloud functions describe "$FUNCTION" --project="$PROJECT" --region="$REGION" --gen2 \
    --format="value(serviceConfig.revision,updateTime)"
fi

# ── Smoke test ──────────────────────────────────────────────
echo
echo "==> Smoke-testing ${URL}"
fails=0
check() {
  local name="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    printf '  PASS  %-38s %s\n' "$name" "$got"
  else
    printf '  FAIL  %-38s got %s, want %s\n' "$name" "$got" "$want"
    fails=$((fails + 1))
  fi
}

check "OPTIONS preflight from ${ORIGIN#https://}" \
  "$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS "$URL" \
      -H "Origin: $ORIGIN" -H 'Access-Control-Request-Method: POST')" "204"

check "  returns Access-Control-Allow-Origin" \
  "$(curl -si -X OPTIONS "$URL" -H "Origin: $ORIGIN" \
      -H 'Access-Control-Request-Method: POST' \
      | grep -ci "^access-control-allow-origin: ${ORIGIN}")" "1"

check "  returns Vary: Origin" \
  "$(curl -si -X OPTIONS "$URL" -H "Origin: $ORIGIN" | grep -ci '^vary: *origin')" "1"

# sendBeacon is always credentialed; without this header the browser drops the
# rating before it is sent, and /feedback never hears about it.
check "  returns Allow-Credentials (ratings)" \
  "$(curl -si -X OPTIONS "$URL/feedback" -H "Origin: $ORIGIN" \
      -H 'Access-Control-Request-Method: POST' \
      | grep -ci '^access-control-allow-credentials: *true')" "1"

check "foreign myshopify origin is refused" \
  "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL" \
      -H 'Origin: https://attacker.myshopify.com' \
      -H 'Content-Type: application/json' -d '{}')" "403"

check "GET is rejected" \
  "$(curl -s -o /dev/null -w '%{http_code}' "$URL")" "405"

check "missing fields rejected" \
  "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL" \
      -H "Origin: $ORIGIN" -H 'Content-Type: application/json' -d '{}')" "400"

# This used to send a 5-byte "photo", which fails decoding before the product
# image host is ever looked at — so it passed whether or not the SSRF guard
# worked. The photo is now a genuine 1x1 JPEG, so the request gets as far as
# the host check and has to be refused THERE: the body must carry the
# product-image wording, not the unreadable-photo one. Still refused before any
# model call (and before any fetch), and the rate-limit slot it takes is
# refunded because product-image failures are not the shopper's.
SMOKE_JPEG='/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='
SSRF_BODY="$(mktemp)"
SSRF_CODE="$(curl -s -o "$SSRF_BODY" -w '%{http_code}' -X POST "$URL" \
      -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
      -d "{\"personImage\":\"$SMOKE_JPEG\",\"frontProductImageUrl\":\"https://169.254.169.254/latest/meta-data/\"}")"
check "non-Shopify image host refused (SSRF)" "$SSRF_CODE" "400"
check "  refused by the host guard, not decode" \
  "$(grep -c "images couldn't be loaded" "$SSRF_BODY")" "1"
rm -f "$SSRF_BODY"

echo
if [[ $fails -eq 0 ]]; then
  echo "All smoke tests passed."
  echo "Next: run a real try-on from a preview theme, then check logs with"
  echo "  gcloud functions logs read $FUNCTION --project=$PROJECT --region=$REGION --gen2 --limit=50 | grep vto_generation"
else
  echo "$fails check(s) failed — do not enable the storefront button yet."
  exit 1
fi

#!/usr/bin/env bash
#
# One-time setup for keyless deploys of the VTO function.
#
#   ./setup-wif.sh
#
# Creates the workload identity pool, the GitHub provider, the deployer
# service account and its role grants — then, if the `gh` CLI is available,
# sets the repository variables and secrets too, so nothing has to be copied
# by hand.
#
# Every step is idempotent: run it again after a failure and it continues
# rather than erroring on what already exists.
#
# Nothing here writes a key. The whole point of this setup is that no
# long-lived credential is ever created, so there is none to store, leak or
# rotate afterwards. See WIF-SETUP.md for the reasoning and for how to revoke.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID}"
REPO="${REPO:?Set REPO to owner/repo}"
POOL="${POOL:-github-pool}"
PROVIDER="${PROVIDER:-github-provider}"
DEPLOY_SA="${DEPLOY_SA:-vto-deployer}"
EXPECT_ACCOUNT="${EXPECT_ACCOUNT:?Set EXPECT_ACCOUNT to the Google account that owns the project}"

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32mok\033[0m  %s\n' "$*"; }
warn() { printf '    \033[33m!\033[0m   %s\n' "$*"; }

# ── Preflight ───────────────────────────────────────────────
say "Checking prerequisites"

command -v gcloud >/dev/null 2>&1 || {
  echo "gcloud is not installed. https://cloud.google.com/sdk/docs/install" >&2
  exit 1
}
ok "gcloud present"

ACTIVE="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -1 || true)"
if [[ -z "$ACTIVE" ]]; then
  echo "No active gcloud account. Run: gcloud auth login" >&2
  exit 1
fi
if [[ "$ACTIVE" != "$EXPECT_ACCOUNT" ]]; then
  # Not fatal — the account that owns the project is what matters, not its
  # name — but deploying into the wrong project is the expensive mistake
  # here, so it is said out loud rather than assumed.
  warn "active account is $ACTIVE, expected $EXPECT_ACCOUNT"
  read -r -p "    Continue with $ACTIVE? [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]] || { echo "Stopped."; exit 1; }
else
  ok "authenticated as $ACTIVE"
fi

gcloud config set project "$PROJECT_ID" >/dev/null 2>&1
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
[[ -n "$PROJECT_NUMBER" ]] || { echo "Could not read project $PROJECT_ID" >&2; exit 1; }
ok "project $PROJECT_ID (number $PROJECT_NUMBER)"

DEPLOY_SA_EMAIL="${DEPLOY_SA}@${PROJECT_ID}.iam.gserviceaccount.com"
WIF_PROVIDER="projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/providers/${PROVIDER}"
MEMBER="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${REPO}"

# ── 1. APIs ─────────────────────────────────────────────────
say "Enabling APIs (slow the first time)"
gcloud services enable \
  cloudresourcemanager.googleapis.com \
  iamcredentials.googleapis.com \
  cloudfunctions.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  run.googleapis.com \
  --project "$PROJECT_ID"
ok "APIs enabled"

# ── 2. Pool and provider ────────────────────────────────────
say "Workload identity pool"
if gcloud iam workload-identity-pools describe "$POOL" \
     --project="$PROJECT_ID" --location=global >/dev/null 2>&1; then
  ok "pool '$POOL' already exists"
else
  gcloud iam workload-identity-pools create "$POOL" \
    --project="$PROJECT_ID" --location=global \
    --display-name="GitHub Actions"
  ok "pool '$POOL' created"
fi

# The attribute condition is the security boundary. Without it ANY repository
# on GitHub can present a token to this pool and be admitted. Scoped to one
# repository rather than the whole owner, because exactly one repository ever
# deploys this function.
say "GitHub OIDC provider (restricted to ${REPO})"
if gcloud iam workload-identity-pools providers describe "$PROVIDER" \
     --project="$PROJECT_ID" --location=global \
     --workload-identity-pool="$POOL" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers update-oidc "$PROVIDER" \
    --project="$PROJECT_ID" --location=global \
    --workload-identity-pool="$POOL" \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository == '${REPO}'"
  ok "provider '$PROVIDER' updated (condition re-applied)"
else
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
    --project="$PROJECT_ID" --location=global \
    --workload-identity-pool="$POOL" \
    --display-name="GitHub" \
    --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository == '${REPO}'"
  ok "provider '$PROVIDER' created"
fi

# ── 3. Deployer service account ─────────────────────────────
say "Deployer service account"
if gcloud iam service-accounts describe "$DEPLOY_SA_EMAIL" \
     --project="$PROJECT_ID" >/dev/null 2>&1; then
  ok "$DEPLOY_SA_EMAIL already exists"
else
  gcloud iam service-accounts create "$DEPLOY_SA" \
    --project="$PROJECT_ID" \
    --display-name="VTO deployer (GitHub Actions)"
  ok "$DEPLOY_SA_EMAIL created"
fi

# ── 4. Only this repository may impersonate it ──────────────
say "Binding ${REPO} to the deployer"
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA_EMAIL" \
  --project="$PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="$MEMBER" >/dev/null
ok "only ${REPO} can act as the deployer"

# ── 5. What a deploy needs, and nothing more ────────────────
say "Granting deploy roles"
for ROLE in \
  roles/browser \
  roles/cloudfunctions.developer \
  roles/run.admin \
  roles/artifactregistry.writer \
  roles/cloudbuild.builds.editor \
  roles/storage.objectAdmin \
  roles/iam.serviceAccountUser
do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${DEPLOY_SA_EMAIL}" \
    --role="$ROLE" --condition=None >/dev/null
  ok "$ROLE"
done

# ── 6. Point GitHub at it ───────────────────────────────────
VTO_GCP_PROJECT_VALUE="${VTO_GCP_PROJECT:-$PROJECT_ID}"

say "GitHub repository configuration"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh variable set GCP_PROJECT      --repo "$REPO" --body "$PROJECT_ID"
  gh variable set VTO_GCP_PROJECT  --repo "$REPO" --body "$VTO_GCP_PROJECT_VALUE"
  gh variable set GCP_DEPLOY_SA    --repo "$REPO" --body "$DEPLOY_SA_EMAIL"
  gh variable set GCP_WIF_PROVIDER --repo "$REPO" --body "$WIF_PROVIDER"
  ok "four variables set"

  if [[ -n "${SHOP_DOMAIN:-}" ]]; then
    gh secret set SHOP_DOMAIN --repo "$REPO" --body "$SHOP_DOMAIN"
    ok "SHOP_DOMAIN set"
  else
    read -r -p "    SHOP_DOMAIN (e.g. your-store.myshopify.com): " shop
    [[ -n "$shop" ]] && gh secret set SHOP_DOMAIN --repo "$REPO" --body "$shop" && ok "SHOP_DOMAIN set"
  fi

  if [[ -n "${OPENAI_API_KEY:-}" ]]; then
    gh secret set OPENAI_API_KEY --repo "$REPO" --body "$OPENAI_API_KEY"
    ok "OPENAI_API_KEY set"
  else
    # -s so the key is never echoed to the terminal or into shell history.
    read -r -s -p "    OPENAI_API_KEY (input hidden, blank to skip): " oai; echo
    if [[ -n "$oai" ]]; then
      gh secret set OPENAI_API_KEY --repo "$REPO" --body "$oai"
      ok "OPENAI_API_KEY set"
      unset oai
    else
      warn "skipped — the gpt-image-2.5-flare fallback will be disabled"
    fi
  fi
else
  warn "gh CLI not available or not logged in — set these by hand:"
  cat <<EOF

  Repository -> Settings -> Secrets and variables -> Actions

  Variables:
    GCP_PROJECT       ${PROJECT_ID}
    VTO_GCP_PROJECT   ${VTO_GCP_PROJECT_VALUE}
    GCP_DEPLOY_SA     ${DEPLOY_SA_EMAIL}
    GCP_WIF_PROVIDER  ${WIF_PROVIDER}

  Secrets:
    SHOP_DOMAIN       <your-store>.myshopify.com
    OPENAI_API_KEY    sk-proj-...
EOF
fi

say "Done"
cat <<EOF

  Run the first deploy:

    gh workflow run deploy-vto.yml --repo ${REPO}

  or: GitHub -> Actions -> "Deploy VTO function" -> Run workflow.

  After that, any push touching backend/ deploys itself.
  To revoke, see WIF-SETUP.md — there is no key to hunt down.

EOF

# Keyless deploys — one-time setup

After this, pushing a change under `backend/` to `main` deploys
the function. No key is stored in the repo, in GitHub, or on anyone's laptop.

## What this replaces, and why it is safer

A service-account JSON key is a permanent credential. It works from anywhere,
for anyone holding the bytes, until someone notices and revokes it — and it
has to travel to wherever the deploy runs, which is exactly how keys end up in
chat logs, screenshots and shell history.

Workload Identity Federation issues no key at all. GitHub signs a token saying
"this run is workflow `deploy-vto.yml`, in repository `your-org/virtual-tryon-kit`,
on `main`". Google checks that claim against a condition you set below and, if
it matches, hands back a credential that expires within the hour. A token
minted for someone else's repository does not satisfy the condition, so it
buys nothing.

## The short way

`./setup-wif.sh` does every step below, idempotently, and — if you have the
`gh` CLI logged in — sets the repository variables and secrets too, so nothing
has to be copied by hand. It prompts for the two secrets rather than taking
them on the command line, with the API key's input hidden so it never reaches
your shell history.

```bash
cd backend
./setup-wif.sh
```

The rest of this file is what that script does, in case you would rather run
it a step at a time or need to change something.

## Before you start

Run these where you are already authenticated (`gcloud auth login`). Every
command is idempotent — re-running is safe.

```bash
export PROJECT_ID='your-gcp-project'   # the project the FUNCTION lives in
export REPO='your-org/virtual-tryon-kit'            # owner/repo, exactly
export POOL='github-pool'
export PROVIDER='github-provider'
export DEPLOY_SA='vto-deployer'

gcloud config set project "$PROJECT_ID"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
echo "project number: $PROJECT_NUMBER"
```

## 1. Enable the APIs

```bash
gcloud services enable \
  cloudresourcemanager.googleapis.com \
  iamcredentials.googleapis.com \
  cloudfunctions.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  run.googleapis.com \
  --project "$PROJECT_ID"
```

`cloudresourcemanager.googleapis.com` is the one that is easy to miss:
`deploy.sh` preflights with `gcloud projects describe`, which goes through
it. A user account attributes quota differently, so the same command can
succeed for you in Cloud Shell while failing for the federated service
account with `SERVICE_DISABLED`.

## 2. Create the identity pool and the GitHub provider

The `--attribute-condition` is the security boundary. Without it, **any**
repository on GitHub can present a token to this pool. This one is scoped to a
single repository rather than the whole organisation, because only one
repository ever needs to deploy this function.

```bash
gcloud iam workload-identity-pools create "$POOL" \
  --project="$PROJECT_ID" --location=global \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global \
  --workload-identity-pool="$POOL" \
  --display-name="GitHub" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository == '${REPO}'"
```

A claim has to be mapped before it can be asserted on — that is why
`attribute.repository` appears in the mapping as well as the condition.

## 3. Create the service account the workflow acts as

```bash
gcloud iam service-accounts create "$DEPLOY_SA" \
  --project="$PROJECT_ID" \
  --display-name="VTO deployer (GitHub Actions)"

DEPLOY_SA_EMAIL="${DEPLOY_SA}@${PROJECT_ID}.iam.gserviceaccount.com"
echo "deploy SA: $DEPLOY_SA_EMAIL"
```

## 4. Let ONLY this repository impersonate it

```bash
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA_EMAIL" \
  --project="$PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${REPO}"
```

To narrow this further to pushes on `main` only, use
`.../attribute.ref/refs/heads/main` instead — `attribute.ref` is already
mapped above. Worth doing if anyone can open a pull request against this repo.

## 5. Grant it what a deploy needs, and nothing more

```bash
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
    --member="serviceAccount:${DEPLOY_SA_EMAIL}" --role="$ROLE" --condition=None
done
```

`roles/browser` is the read-only role that grants
`resourcemanager.projects.get` — deploy.sh preflights with `gcloud projects
describe`, and none of the deploy roles include it, so without this the
deploy fails before it starts. `roles/iam.serviceAccountUser` is what lets the
deployer attach the function's runtime service account; `run.admin` and the registry/build roles are there
because a gen2 function is a Cloud Run service built by Cloud Build.

If a deploy later fails with a permission error, the message names the exact
missing permission — add the role that grants it rather than widening to
`roles/editor`.

## 6. Tell GitHub where to point

Repository → Settings → Secrets and variables → Actions.

**Variables** (not secret — none of these is a credential):

| Name | Value |
|---|---|
| `GCP_PROJECT` | `your-gcp-project` |
| `VTO_GCP_PROJECT` | the project billed for Gemini (same value unless it differs) |
| `GCP_DEPLOY_SA` | the `$DEPLOY_SA_EMAIL` printed in step 3 |
| `GCP_WIF_PROVIDER` | printed by the command below |

```bash
echo "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/providers/${PROVIDER}"
```

**Secrets**:

| Name | Value |
|---|---|
| `SHOP_DOMAIN` | `<your-store>.myshopify.com` |
| `OPENAI_API_KEY` | `sk-proj-…` — the `gpt-image-2.5-flare` fallback |

`OPENAI_API_KEY` is the only real secret here, and it is the one credential
this design cannot avoid storing, because it belongs to OpenAI rather than
Google. `SHOP_DOMAIN` is not sensitive; it is a secret only to keep it out of
public logs.

## 7. Run it

Actions → **Deploy VTO function** → *Run workflow*. It installs, runs the 93
checks, authenticates, deploys, and smoke-tests what it deployed. After that,
any push touching `backend/` does the same thing by itself.

## Revoking

To cut off GitHub entirely, without touching anything else:

```bash
gcloud iam service-accounts remove-iam-policy-binding "$DEPLOY_SA_EMAIL" \
  --project="$PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${REPO}"
```

Or disable the provider, which stops every repository at once:

```bash
gcloud iam workload-identity-pools providers update-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global \
  --workload-identity-pool="$POOL" --disabled
```

There is no key to hunt down in either case, which is the point.

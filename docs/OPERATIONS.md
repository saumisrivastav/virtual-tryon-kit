# Running the function

## Buckets

Both are optional in development. In production set `VTO_IDEM_BUCKET`, otherwise two instances can bill the same try-on.

```bash
P=your-gcp-project
gcloud storage buckets create gs://your-vto-idem-bucket --project=$P --location=asia-south1 --uniform-bucket-level-access
echo '{"rule":[{"action":{"type":"Delete"},"condition":{"age":1}}]}' > /tmp/lifecycle.json
gcloud storage buckets update gs://your-vto-idem-bucket --lifecycle-file=/tmp/lifecycle.json
```

The function's service account needs `roles/storage.objectAdmin` on each bucket.

### Gallery bucket

Only needed for the "recent looks" strip. It holds pictures of real shoppers, so make single files readable without letting anyone list the bucket. `roles/storage.legacyObjectReader` does that. `roles/storage.objectViewer` also allows listing, so do not use it here.

```bash
B=gs://your-vto-gallery-bucket
gcloud storage buckets add-iam-policy-binding $B --member=allUsers --role=roles/storage.legacyObjectReader
curl -s -o /dev/null -w '%{http_code}\n' "https://storage.googleapis.com/storage/v1/b/your-vto-gallery-bucket/o?maxResults=1"   # want 401 or 403
```

A look is stored under `sha256("vto-look:" + generationId)`. The generationId can replay a full result for a day, so it never appears in a public path.

## Deploying from GitHub

`backend/setup-wif.sh` sets up keyless deploys (see `backend/WIF-SETUP.md`). It also needs these repository variables: `ALLOWED_ORIGINS`, `VTO_IDEM_BUCKET`, `VTO_GCP_PROJECT`, and optionally `VTO_BRAND_NAME`, `VTO_GALLERY_BUCKET` and `VTO_GALLERY_AUTOPUBLISH`.

"Run workflow" runs the selected branch's own copy of the file, so the `if:` in the workflow is not enough. Limit the provider to main as well:

```bash
gcloud iam workload-identity-pools providers update-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global --workload-identity-pool="$POOL" \
  --attribute-condition="assertion.repository == '${REPO}' && assertion.ref == 'refs/heads/main'"
```

## Check after each deploy

```bash
gcloud logging read 'resource.labels.service_name="virtual-tryon" AND jsonPayload.tag="vto_request"' \
  --project=your-gcp-project --freshness=1h --limit=500 --format='value(jsonPayload.xffHops)' | sort | uniq -c
```

`xffHops` should be 1. If it is a steady 2, a proxy in front of the function is adding its own address and every shopper is sharing one rate limit.

## Rolling back

```bash
gcloud run revisions list --service=virtual-tryon --region=asia-south1 --project=your-gcp-project
gcloud run services update-traffic virtual-tryon --region=asia-south1 --to-revisions=<previous>=100 --project=your-gcp-project
```

## Taking a look down

```bash
cd backend
export PROJECT=your-gcp-project VTO_GALLERY_BUCKET=your-vto-gallery-bucket
./tools/hide-look.sh list
./tools/hide-look.sh hide <lookId>
./tools/hide-look.sh purge <lookId>
./tools/hide-look.sh panic            # stops serving all of them
```

## Timeouts

Keep this order when changing any of them:

`VTO_CALL_TIMEOUT_MS` (150s) < `VTO_BUDGET_MS` (210s) < `REQUEST_TIMEOUT_MS` in `vto.js` (230s) < the function's `--timeout` (240s) < `VTO_CLAIM_STALE_MS` (250s)

## Things that cost time to find out

- The photo has to go up at 2048px. At 1024px a head is about 140px tall and the face comes back as somebody else.
- A safety block from Gemini is a 200 with no image and a `finishReason`, not an HTTP error. It has usually been billed.
- `thinkingConfig` works on the 3.x models only. The 2.5 image model rejects it.
- `req.ip` is the leftmost `X-Forwarded-For` entry, which the caller controls. The limiter uses the last entry.
- Fit data goes to the prompt as numbers and fixed words only. Do not add a free text field to it, because it turns the endpoint into an open image generator.

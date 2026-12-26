# virtual-tryon-kit

Virtual try-on for Shopify clothing stores. A shopper uploads one photo and gets back a studio-style picture of themselves wearing the product, front and back, with a size recommendation. It was built for a live menswear store and moved here with the store-specific parts taken out.

## How it works

1. The shopper taps "Try on" on a product page, agrees to the photo notice and picks a photo.
2. They answer three questions (height, weight, build). `size-chart-engine.js` works out a size from your charts.
3. `vto.js` resizes the photo and posts it with the product images to a Cloud Function.
4. The function calls Gemini. If Gemini is down, over quota or returns nothing, it tries OpenAI once per view. It does not retry elsewhere on a safety block or an unreadable photo.
5. The result comes back as WebP and stays in the shopper's browser. The uploaded photo is never written to storage.

## What's in here

| Path | What it is |
|---|---|
| `backend/api/virtual-tryon.js` | The Cloud Function: validation, model calls, `/feedback`, `/gallery` |
| `backend/lib/prompts.js` | Front and back prompts for tops and bottoms |
| `backend/lib/rate-limit.js` | Per-address limits (8 an hour, 30 a day by default) |
| `backend/lib/idem-store.js` | Stops one try-on being generated and billed twice |
| `backend/lib/gallery-store.js` | Optional "recent looks" strip, and takedowns |
| `backend/tools/` | Pull a look down, seed the strip from catalogue photos |
| `shopify/` | Assets, snippets, theme settings and the layout snippet |
| `docs/` | Installing the widget, and running the function |

## Try it locally

Needs Node 22. The test suite uses a local mock, so it needs no keys and costs nothing.

```bash
cd backend
npm ci
./test/run-tests.sh
```

To run the function against the real models:

```bash
cp .env.example .env      # fill in GEMINI_API_KEY, ALLOWED_ORIGINS, SHOP_DOMAIN
set -a; . ./.env; set +a
npm start                 # http://localhost:8080
```

## Deploy

```bash
cd backend
export PROJECT='your-gcp-project'
export VTO_GCP_PROJECT="$PROJECT"          # or GEMINI_API_KEY, not both
export ALLOWED_ORIGINS='https://example-store.com,https://www.example-store.com'
export SHOP_DOMAIN='your-store.myshopify.com'
export VTO_IDEM_BUCKET='your-vto-idem-bucket'
export OPENAI_API_KEY='sk-...'             # optional fallback
./deploy.sh
```

Then follow [docs/INSTALL.md](docs/INSTALL.md) for the theme. The deploy workflow stays skipped until `GCP_WIF_PROVIDER` is set as a repository variable.

## Before you go live

- Name Google and OpenAI as photo processors in the privacy policy.
- `VTO_GALLERY_AUTOPUBLISH` is `false`. Turn it on only if shoppers have agreed to their looks being shown to other people. There is no review step.
- There is no global spend cap. The limits are per address and per instance, so set billing alerts with both providers.
- Test with real phone selfies. Studio photos are the easy case.

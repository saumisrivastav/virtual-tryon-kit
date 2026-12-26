# Installing the widget in a Shopify theme

Work on a duplicate theme first.

1. Copy `shopify/assets/*` into the theme's `assets/`, and `shopify/snippets/*` into `snippets/`.
2. Add the object in `shopify/settings_schema.snippet.json` to the array in `config/settings_schema.json`.
3. Paste `shopify/layout.snippet.liquid` into `layout/theme.liquid`, just before `</body>`.
4. Put the button on the product page, inside the product section:

   ```liquid
   {% render 'vto-button', product: product, placement: 'block', block: block %}
   ```

   `placement: 'gallery'` gives the small pill for the corner of the product gallery. Its parent needs `position: relative`.
5. In Theme settings > Virtual Try-On, paste the function URL and switch it on.

## Size charts

`snippets/size-chart-data.liquid` ships with sample numbers. Replace them with your own spec sheets, because the recommendation is only as good as this table. Set the product metafield `custom.size_chart` to a chart key, or edit the product type fallback in `snippets/size-chart-key.liquid`. A product with no chart still gets try-on, without the size step.

## Product images

| Metafield | Type | Use |
|---|---|---|
| `custom.vto_front_image` | File (image) | Garment front |
| `custom.vto_back_image` | File (image) | Garment back |
| `custom.vto_fit_hint` | Text | `oversized`, `fitted` or `relaxed` |

Without the metafields the snippet looks for "front" and "back" in the alt text and file name, and skips files named on-model, lifestyle, detail or campaign. If it finds no back image the back view is dropped.

## Bottoms

Leave "Offer try-on on bottoms" off until the function is deployed, then test it on a few products. Bottoms use their own prompts and the shopper keeps their own top.

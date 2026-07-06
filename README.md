# MSI Product Scraper

A small Playwright scraper that extracts product data from a single MSI product
detail page and writes a normalized JSON object to `output/product.json`.

Target page:
https://us-store.msi.com/Motherboards/Intel-Platform-Motherboard/INTEL-Z890/MAG-Z890-TOMAHAWK-WIFI

## Setup

```bash
npm install
npx playwright install chromium
```

## Run

```bash
npm run scrape
```

This opens the product page in headless Chromium, waits for the page content
to load, extracts the fields below, and writes/overwrites
`output/product.json`.

## Extraction strategy

The page is checked for a `Product` node inside any `application/ld+json`
structured data block first (name, brand, description, offers/price,
gtin, mpn, aggregateRating) since structured data is the most stable
source when present. Any field missing from structured data falls back to
DOM extraction:

- **Breadcrumbs / category** — the breadcrumb navigation list.
- **Price / sale price** — the visible price text near the product buy box;
  when two dollar amounts are present (regular vs. discounted) the first is
  treated as `price` and the second as `sale_price`.
- **Availability** — free text ("In Stock" / "Out of Stock" / "Pre-order")
  normalized to the fixed schema values.
- **Images** — `og:image` for the main image, gallery/thumbnail `<img>` tags
  for additional images (deduplicated).
- **Specs** — the specification table (or definition list) on the page,
  read generically as name/value pairs rather than hardcoded row indices.

Any field that can't be found is set to `null` (or `[]` for list fields),
per the task schema. Nothing is hardcoded — all values are read from the
live page at runtime.

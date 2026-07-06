const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth")();

chromium.use(stealth);

const TARGET_URL =
  "https://us-store.msi.com/Motherboards/Intel-Platform-Motherboard/INTEL-Z890/MAG-Z890-TOMAHAWK-WIFI";

const OUTPUT_PATH = path.join(__dirname, "..", "output", "product.json");

function parsePrice(raw) {
  if (!raw) return null;
  const match = String(raw)
    .replace(/,/g, "")
    .match(/(\d+(\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

function cleanText(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).replace(/\s+/g, " ").trim();
  return text.length ? text : null;
}

function normalizeAvailability(raw) {
  if (!raw) return null;
  const text = raw.toLowerCase();
  if (/out of stock|sold out|unavailable/.test(text)) return "out_of_stock";
  if (/pre-?order/.test(text)) return "pre_order";
  if (/in stock|available/.test(text)) return "in_stock";
  return null;
}

function dedupeUrls(urls) {
  const seen = new Set();
  const result = [];
  for (const url of urls) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    result.push(url);
  }
  return result;
}

function findProductInJsonLd(jsonLdBlocks) {
  for (const raw of jsonLdBlocks) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const candidates = Array.isArray(parsed)
      ? parsed
      : parsed["@graph"]
        ? parsed["@graph"]
        : [parsed];

    const product = candidates.find((node) => {
      const type = node && node["@type"];
      return (
        type === "Product" || (Array.isArray(type) && type.includes("Product"))
      );
    });
    if (product) return product;
  }
  return null;
}

async function extractJsonLd(page) {
  const blocks = await page
    .locator('script[type="application/ld+json"]')
    .allTextContents();
  return findProductInJsonLd(blocks);
}

async function extractBreadcrumbs(page) {
  const items = await page.evaluate(() => {
    const selectors = [
      'nav[aria-label="breadcrumb"] li',
      "ol.breadcrumb li",
      ".breadcrumb li",
      '[class*="breadcrumb"] li',
    ];
    for (const selector of selectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 1) {
        return nodes.map((node) => {
          const link = node.querySelector("a");
          return {
            name: (link ? link.textContent : node.textContent).trim(),
            url: link ? link.href : null,
          };
        });
      }
    }
    return [];
  });

  return items.filter(
    (item) => item.name && item.name.toLowerCase() !== "home",
  );
}

async function extractSpecs(page) {
  return page.evaluate(() => {
    const rows = [];

    const tables = Array.from(document.querySelectorAll("table"));
    for (const table of tables) {
      const trs = Array.from(table.querySelectorAll("tr"));
      for (const tr of trs) {
        const cells = Array.from(tr.querySelectorAll("th, td"));
        if (cells.length >= 2) {
          const name = cells[0].textContent.replace(/\s+/g, " ").trim();
          const value = cells[1].textContent.replace(/\s+/g, " ").trim();
          if (name) rows.push({ name, value: value || null });
        }
      }
    }
    if (rows.length) return rows;

    const dls = Array.from(document.querySelectorAll("dl"));
    for (const dl of dls) {
      const dts = Array.from(dl.querySelectorAll("dt"));
      for (const dt of dts) {
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === "DD") {
          const name = dt.textContent.replace(/\s+/g, " ").trim();
          const value = dd.textContent.replace(/\s+/g, " ").trim();
          if (name) rows.push({ name, value: value || null });
        }
      }
    }
    return rows;
  });
}

async function extractImages(page) {
  const ogImage = await page
    .locator('meta[property="og:image"]')
    .first()
    .getAttribute("content")
    .catch(() => null);

  const galleryImages = await page.evaluate(() => {
    const selectors = [
      '[class*="thumb"] img',
      '[class*="gallery"] img',
      '[class*="product"] img',
      'img[src*="catalog"]',
    ];
    const urls = [];
    for (const selector of selectors) {
      document.querySelectorAll(selector).forEach((img) => {
        const src = img.getAttribute("src") || img.getAttribute("data-src");
        if (src) urls.push(src);
      });
      if (urls.length) break;
    }
    return urls;
  });

  const absolute = (url) => {
    try {
      return new URL(url, page.url()).href;
    } catch {
      return url;
    }
  };

  const mainImage = ogImage
    ? absolute(ogImage)
    : galleryImages[0]
      ? absolute(galleryImages[0])
      : null;
  const allGallery = dedupeUrls(galleryImages.map(absolute));
  const additionalImages = allGallery.filter((url) => url !== mainImage);

  return { mainImage, additionalImages };
}

async function extractPriceAndAvailability(page) {
  const data = await page.evaluate(() => {
    const oldPriceEl = document.querySelector(".prices-old, #prices-old");
    const rawOldPrice = oldPriceEl ? oldPriceEl.textContent : null;

    const newPriceEl = document.querySelector(".prices-new, #prices-new");
    const rawNewPrice = newPriceEl ? newPriceEl.textContent : null;

    const mainContainer =
      document.querySelector(".product-info-main") || document.body;
    const stockMatch = mainContainer.textContent.match(
      /in stock|out of stock|pre-?order/i,
    );

    return {
      rawOldPrice,
      rawNewPrice,
      rawStock: stockMatch ? stockMatch[0] : null,
    };
  });

  const parsedOldPrice = parsePrice(data.rawOldPrice);
  const parsedNewPrice = parsePrice(data.rawNewPrice);

  let price = null;
  let salePrice = null;

  if (parsedOldPrice && parsedNewPrice) {
    price = parsedOldPrice;
    salePrice = parsedNewPrice;
  } else if (parsedNewPrice && !parsedOldPrice) {
    price = parsedNewPrice;
  } else if (parsedOldPrice && !parsedNewPrice) {
    price = parsedOldPrice;
  }

  return {
    price,
    salePrice,
    availability: normalizeAvailability(data.rawStock),
  };
}

async function extractItemId(page) {
  return page.evaluate(() => {
    const input = document.querySelector(
      'input[name="product_id"], [data-product-id], [data-productid]',
    );
    if (input) {
      return (
        input.getAttribute("value") ||
        input.getAttribute("data-product-id") ||
        input.getAttribute("data-productid") ||
        null
      );
    }
    return null;
  });
}

async function assertNotBlocked(page) {
  const title = await page.title();
  const bodySnippet = (
    await page
      .locator("body")
      .innerText()
      .catch(() => "")
  ).slice(0, 300);
  const blocked =
    /access denied|are you a human|request blocked|attention required|captcha/i.test(
      title + " " + bodySnippet,
    );
  if (blocked) {
    throw new Error(
      `Blocked by the site's bot protection (page title: "${title}"). ` +
        "Try running with headless: false, double-check the stealth context settings, " +
        "or add a delay/retry as described in the README.",
    );
  }
}

async function scrapeProduct(page) {
  await page.goto("https://us-store.msi.com/", {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await page.waitForTimeout(2000);

  await page.goto(TARGET_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });

  await page.waitForTimeout(2000);
  await assertNotBlocked(page);

  await page
    .locator("h1")
    .first()
    .waitFor({ state: "visible", timeout: 30000 });
  await page
    .waitForLoadState("networkidle", { timeout: 15000 })
    .catch(() => {});

  const jsonLd = await extractJsonLd(page);
  const breadcrumbs = await extractBreadcrumbs(page);
  const specs = await extractSpecs(page);
  const { mainImage, additionalImages } = await extractImages(page);
  const { price, salePrice, availability } =
    await extractPriceAndAvailability(page);
  const itemId = await extractItemId(page);

  const title =
    cleanText(jsonLd?.name) ||
    cleanText(await page.locator("h2").first().textContent());

  const brand =
    cleanText(
      typeof jsonLd?.brand === "string" ? jsonLd.brand : jsonLd?.brand?.name,
    ) || "MSI";

  const domDescription = await page.evaluate(() => {
    const h2 = document.querySelector("h2.crop-text-2.title");
    if (h2) {
      let sibling = h2.nextElementSibling;

      while (sibling) {
        if (sibling.tagName === "DIV") {
          const p = sibling.querySelector("p");
          return p ? p.textContent : sibling.textContent;
        }
        sibling = sibling.nextElementSibling;
      }
    }
    return null;
  });

  const description =
    cleanText(domDescription) ||
    cleanText(jsonLd?.description) ||
    cleanText(
      await page
        .locator('meta[name="description"]')
        .first()
        .getAttribute("content")
        .catch(() => null),
    );

  const offers = Array.isArray(jsonLd?.offers)
    ? jsonLd.offers[0]
    : jsonLd?.offers;
  const jsonLdPrice = parsePrice(offers?.price);
  const jsonLdAvailability = offers?.availability
    ? normalizeAvailability(String(offers.availability))
    : null;

  const rating = jsonLd?.aggregateRating;

  const productCategory =
    breadcrumbs.map((crumb) => crumb.name).join(" > ") || null;

  return {
    url: page.url(),
    item_id: cleanText(jsonLd?.sku) || cleanText(itemId),
    title,
    brand,
    product_category: productCategory,
    category_tree: breadcrumbs,
    description,
    price: jsonLdPrice ?? price,
    sale_price: salePrice,
    availability: jsonLdAvailability || availability,
    image_url: mainImage,
    additional_image_urls: additionalImages,
    specs,
    star_rating: rating?.ratingValue ? Number(rating.ratingValue) : null,
    review_count: rating?.reviewCount ? Number(rating.reviewCount) : null,
    gtin: cleanText(
      jsonLd?.gtin13 || jsonLd?.gtin || jsonLd?.gtin12 || jsonLd?.gtin8,
    ),
    mpn: cleanText(jsonLd?.mpn),
    scraped_at: new Date().toISOString(),
  };
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
      "--window-size=1366,900",
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: "en-US",
    timezoneId: "America/New_York",
    extraHTTPHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "Sec-Fetch-Site": "none",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-User": "?1",
      "Sec-Fetch-Dest": "document",
    },
  });

  const page = await context.newPage();

  try {
    const product = await scrapeProduct(page);

    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(product, null, 2), "utf-8");

    console.log(`Saved product data to ${OUTPUT_PATH}`);
  } catch (error) {
    console.error("Scraping failed:", error.message);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();

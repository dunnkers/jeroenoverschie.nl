#!/usr/bin/env node
// Fails the build if the exported static HTML loads an image from another
// host. The site's Content-Security-Policy has `img-src 'self' data:` (see
// docs/cloudflare.md), so such an image would be blocked in the browser and
// show up broken. The usual cause is Ghost's built-in Unsplash picker, which
// hot-links images.unsplash.com instead of uploading the file.
//
// Fix: `source scripts/ghost-env.sh && node scripts/import-external-images.js --fix`
// downloads every external image into Ghost and points the content at it.
//
// Checks <img src/srcset>, <source srcset>, <video poster>, <image href>
// (SVG), <link rel="preload" as="image"> and CSS url(...) in style attributes
// and <style> blocks. Runs after replace-in-file, so the site's own URLs are
// https://jeroenoverschie.nl by then; relative URLs and data: are fine.

const fs = require("fs");
const path = require("path");

const STATIC_DIR = path.join(__dirname, "..", "static");
const OWN_HOSTS = new Set(["jeroenoverschie.nl", "localhost:2368"]);

const TAG_RE = /<(img|source|video|image|link)\b[^>]*>/gi;
const ATTR_RE = /\s(src|srcset|poster|href|xlink:href|as|rel)\s*=\s*("([^"]*)"|'([^']*)')/gi;
const STYLE_ATTR_RE = /\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi;
const STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

function decode(url) {
  return url
    .trim()
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, "&");
}

function isExternal(url) {
  url = decode(url);
  if (!/^(https?:)?\/\//i.test(url)) return false; // relative, data:, blob:, #frag
  try {
    return !OWN_HOSTS.has(new URL(url, "https://jeroenoverschie.nl").host);
  } catch {
    return true;
  }
}

function srcsetUrls(value) {
  return value.split(",").map((part) => part.trim().split(/\s+/)[0]).filter(Boolean);
}

function findInHtml(html) {
  const found = [];
  for (const [tag, name] of html.matchAll(TAG_RE)) {
    const attrs = {};
    for (const m of tag.matchAll(ATTR_RE)) attrs[m[1].toLowerCase()] = m[3] ?? m[4];
    const urls = [];
    const el = name.toLowerCase();
    if (el === "link") {
      if (/\bpreload\b/i.test(attrs.rel || "") && attrs.as === "image" && attrs.href) urls.push(attrs.href);
    } else {
      if (attrs.src) urls.push(attrs.src);
      if (attrs.srcset) urls.push(...srcsetUrls(attrs.srcset));
      if (attrs.poster) urls.push(attrs.poster);
      if (el === "image") urls.push(attrs.href, attrs["xlink:href"]);
    }
    // <source> inside <video>/<audio> is media, not an image; media-src is
    // also 'self', so flag it all the same.
    found.push(...urls.filter((u) => u && isExternal(u)));
  }
  const css = [
    ...[...html.matchAll(STYLE_ATTR_RE)].map((m) => m[2] ?? m[3]),
    ...[...html.matchAll(STYLE_BLOCK_RE)].map((m) => m[1]),
  ];
  for (const block of css) {
    for (const m of block.replace(/&quot;/g, '"').matchAll(CSS_URL_RE)) {
      if (isExternal(m[2])) found.push(m[2]);
    }
  }
  return found;
}

function main() {
  const files = fs
    .readdirSync(STATIC_DIR, { recursive: true })
    .filter((f) => f.endsWith(".html"));
  const hits = new Map(); // url -> pages
  for (const file of files) {
    const html = fs.readFileSync(path.join(STATIC_DIR, file), "utf8");
    for (const raw of findInHtml(html)) {
      // One line per image, not per srcset width: drop the query string.
      const url = decode(raw).split("?")[0];
      if (!hits.has(url)) hits.set(url, new Set());
      hits.get(url).add("/" + file.replace(/index\.html$/, ""));
    }
  }
  if (hits.size === 0) {
    console.log(`check-external-images: ${files.length} pages, no external images.`);
    return;
  }
  console.error(`check-external-images: ${hits.size} external image URL(s), blocked by the CSP (img-src 'self'):`);
  for (const [url, pages] of hits) {
    const list = [...pages];
    console.error(`  ${url}\n    on ${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}`);
  }
  console.error(
    "\nImport them into Ghost, then rebuild:\n" +
      "  source scripts/ghost-env.sh && node scripts/import-external-images.js --fix"
  );
  process.exit(1);
}

if (require.main === module) main();
module.exports = { findInHtml, isExternal };

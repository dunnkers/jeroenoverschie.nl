#!/usr/bin/env node
// Finds images that Ghost content hot-links from another host (typically
// images.unsplash.com, from Ghost's built-in Unsplash picker) and, with
// --fix, downloads each one, uploads it through the Admin API and points the
// content at the uploaded copy. The site's CSP (`img-src 'self' data:`)
// blocks external images, and scripts/check-external-images.js fails the
// build when any are left.
//
// Usage (from the repo root, with the local Ghost container running):
//   source scripts/ghost-env.sh && node scripts/import-external-images.js        # report only
//   source scripts/ghost-env.sh && node scripts/import-external-images.js --fix  # import + update
//
// Covers posts and pages (all statuses: feature/OG/Twitter images, and image,
// gallery, bookmark, header, product and HTML/markdown cards in the lexical
// body), tags, users, and the site settings (logo, icon, cover, OG/Twitter).
// Unsplash's attribution, which the picker puts in the caption, is kept.
// After --fix, commit content/data/ghost-local.db and content/images/.

const crypto = require("crypto");
const path = require("path");

const FIX = process.argv.includes("--fix");
const { ADMIN_API_KEY, API_URL = "http://localhost:2368" } = process.env;
if (require.main === module && !ADMIN_API_KEY) {
  console.error("ADMIN_API_KEY/API_URL not set: run `source scripts/ghost-env.sh` first.");
  process.exit(2);
}
const API = `${API_URL.replace(/\/$/, "")}/ghost/api/admin`;
const OWN_HOSTS = new Set([new URL(API_URL).host, "jeroenoverschie.nl"]);

// Lexical properties that hold an image URL, per node type.
const LEXICAL_IMAGE_KEYS = {
  image: ["src"],
  gallery: ["images[].src"],
  bookmark: ["metadata.icon", "metadata.thumbnail"],
  header: ["backgroundImageSrc"],
  product: ["productImageSrc"],
  video: ["thumbnailSrc", "customThumbnailSrc"],
  audio: ["thumbnailSrc"],
  signup: ["backgroundImageSrc"],
};
// HTML-bearing cards: rewrite <img src/srcset> inside them.
const LEXICAL_HTML_KEYS = { html: ["html"], markdown: ["markdown"] };
const HTML_IMG_TAG_RE = /<(?:img|source)\b[^>]*>/gi;
const HTML_IMG_ATTR_RE = /(\s(?:src|srcset)\s*=\s*["'])([^"']+)(["'])/gi;
const MD_IMG_URL_RE = /(!\[[^\]]*\]\()(\S+?)(\s|\))/g;

function token() {
  const [id, secret] = ADMIN_API_KEY.split(":");
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT", kid: id });
  const body = b64({ iat, exp: iat + 300, aud: "/admin/" });
  const sig = crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(`${head}.${body}`).digest("base64url");
  return `Ghost ${head}.${body}.${sig}`;
}

async function api(method, endpoint, body) {
  const res = await fetch(`${API}${endpoint}`, {
    method,
    headers: { Authorization: token(), ...(body && !(body instanceof FormData) && { "Content-Type": "application/json" }) },
    body: body instanceof FormData ? body : body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${endpoint}: ${res.status} ${JSON.stringify(json.errors || json)}`);
  return json;
}

function isExternal(url) {
  if (typeof url !== "string" || !/^(https?:)?\/\//i.test(url)) return false;
  try {
    return !OWN_HOSTS.has(new URL(url, API_URL).host);
  } catch {
    return false;
  }
}

// --- downloading and uploading ------------------------------------------

const EXT_BY_TYPE = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg", "image/avif": ".avif", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico" };
const imported = new Map(); // external URL -> Promise<local URL>

function uploadName(url, type) {
  const u = new URL(url, API_URL);
  let base = path.basename(decodeURIComponent(u.pathname)).replace(/\.[a-z0-9]+$/i, "") || u.hostname;
  if (u.hostname.endsWith("gravatar.com")) base = `gravatar-${base}`;
  base = base.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "image";
  return base + (EXT_BY_TYPE[type] || ".jpg");
}

function importImage(url) {
  if (!imported.has(url)) {
    imported.set(url, (async () => {
      // Unsplash serves the image at the requested width; ask for a size
      // large enough for Ghost to make its own responsive variants from.
      let fetchUrl = url;
      const u = new URL(url, API_URL);
      if (u.hostname === "images.unsplash.com") {
        u.searchParams.set("w", "2400");
        fetchUrl = u.toString();
      }
      const res = await fetch(fetchUrl, { redirect: "follow" });
      if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`);
      const type = (res.headers.get("content-type") || "").split(";")[0].trim();
      if (!type.startsWith("image/")) throw new Error(`download ${url}: not an image (${type || "no content-type"})`);
      const form = new FormData();
      form.append("file", new Blob([await res.arrayBuffer()], { type }), uploadName(url, type));
      form.append("purpose", type === "image/x-icon" || type === "image/vnd.microsoft.icon" ? "icon" : "image");
      const { images } = await api("POST", "/images/upload/", form);
      return images[0].url;
    })());
  }
  return imported.get(url);
}

// Collects external URLs (pass 1), or replaces them using `map` (pass 2).
function walkLexical(node, visit) {
  if (Array.isArray(node)) return node.forEach((n) => walkLexical(n, visit));
  if (!node || typeof node !== "object") return;
  for (const keyPath of LEXICAL_IMAGE_KEYS[node.type] || []) visitPath(node, keyPath.split("."), visit);
  for (const key of LEXICAL_HTML_KEYS[node.type] || []) {
    if (typeof node[key] !== "string") continue;
    // A src is one URL; a srcset is "url 400w, url 800w".
    const replaceUrls = (m, pre, value, post) =>
      pre +
      (!/srcset/i.test(pre)
        ? visit(value) ?? value
        : value
        .split(",")
        .map((part) => {
          const [u, ...rest] = part.trim().split(/\s+/);
          return [visit(u) ?? u, ...rest].join(" ");
        })
        .join(", ")) +
      post;
    node[key] =
      node.type === "markdown"
        ? node[key].replace(MD_IMG_URL_RE, replaceUrls)
        : node[key].replace(HTML_IMG_TAG_RE, (tag) => tag.replace(HTML_IMG_ATTR_RE, replaceUrls));
  }
  for (const value of Object.values(node)) if (value && typeof value === "object") walkLexical(value, visit);
}

function visitPath(obj, [head, ...rest], visit) {
  if (!obj) return;
  if (head.endsWith("[]")) return (obj[head.slice(0, -2)] || []).forEach((item) => visitPath(item, rest, visit));
  if (rest.length) return visitPath(obj[head], rest, visit);
  if (typeof obj[head] === "string") obj[head] = visit(obj[head]) ?? obj[head];
}

// Applies `visit` to every image URL of a resource; returns the changed fields.
function scan(resource, fields, visit) {
  const changed = {};
  for (const f of fields) {
    if (typeof resource[f] === "string") {
      const v = visit(resource[f]);
      if (v !== undefined && v !== resource[f]) changed[f] = v;
    }
  }
  if (resource.lexical) {
    const tree = JSON.parse(resource.lexical);
    walkLexical(tree.root, visit);
    const lexical = JSON.stringify(tree);
    if (lexical !== resource.lexical) changed.lexical = lexical;
  }
  return changed;
}

async function processResources(kind, endpoint, fields, label) {
  const list = (await api("GET", endpoint))[kind];
  let count = 0;
  for (const res of list) {
    const found = new Set();
    scan(res, fields, (u) => (isExternal(u) ? (found.add(u), undefined) : undefined));
    if (!found.size) continue;
    count++;
    console.log(`${kind.slice(0, -1)} ${label(res)}:`);
    for (const u of found) console.log(`  ${u}`);
    if (!FIX) continue;
    const map = new Map();
    for (const u of found) map.set(u, await importImage(u));
    const changed = scan(res, fields, (u) => map.get(u));
    await api("PUT", `${endpoint.split("?")[0]}${res.id}/`, { [kind]: [{ ...changed, updated_at: res.updated_at }] });
    for (const [from, to] of map) console.log(`  -> ${to}  (was ${from.split("?")[0]})`);
  }
  return count;
}

async function main() {
  const postFields = ["feature_image", "og_image", "twitter_image"];
  let total = 0;
  total += await processResources("posts", "/posts/?limit=all&formats=lexical&filter=status:[draft,published,scheduled,sent]", postFields, (p) => `"${p.title}" (${p.status})`);
  total += await processResources("pages", "/pages/?limit=all&formats=lexical&filter=status:[draft,published,scheduled]", postFields, (p) => `"${p.title}" (${p.status})`);
  total += await processResources("tags", "/tags/?limit=all", ["feature_image", "og_image", "twitter_image"], (t) => `"${t.name}"`);
  total += await processResources("users", "/users/?limit=all", ["profile_image", "cover_image"], (u) => `"${u.name}"`);

  const { settings } = await api("GET", "/settings/");
  const settingKeys = ["logo", "icon", "cover_image", "og_image", "twitter_image"];
  const external = settings.filter((s) => settingKeys.includes(s.key) && isExternal(s.value));
  if (external.length) {
    total++;
    console.log("settings:");
    for (const s of external) console.log(`  ${s.key}: ${s.value}`);
    if (FIX) {
      const updated = [];
      for (const s of external) updated.push({ key: s.key, value: await importImage(s.value) });
      await api("PUT", "/settings/", { settings: updated });
      for (const s of updated) console.log(`  -> ${s.key}: ${s.value}`);
    }
  }

  if (!total) console.log("No external images in Ghost content.");
  else if (!FIX) console.log(`\n${total} item(s) with external images. Rerun with --fix to import them into Ghost.`);
  else console.log(`\nImported ${imported.size} image(s). Commit content/data/ghost-local.db and content/images/.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
module.exports = { scan, isExternal };

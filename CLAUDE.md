# jeroenoverschie.nl

Personal blog on Ghost CMS, statically exported via `gssg` and hosted on
GitHub Pages (no live backend in production — see `.github/workflows/deploy_website.yaml`).
The theme lives in `content/themes/dunnkers-theme-edition` (a fork of
Ghost's Edition theme), mounted into Ghost as part of `content/`. It was
imported from the old `dunnkers/ghost-dunnkers-theme-edition` repo
(archived, read-only) as a single commit; look there for its earlier
history, but make all theme changes here. Its `package.json` is also
Ghost's theme manifest (`config`, `card_assets`, custom settings), so it
stays separate from the root one.

### Theme build

Inside the theme folder, install with `npm ci` (its `package-lock.json`
is committed; `npm install` can rewrite it) and build with gulp
(`npm run dev` to watch, `npm run build` once). The build writes
`assets/built/` and `locales/`, both committed and served as-is: the
deploy never builds the theme. The Theme Check workflow
(`.github/workflows/theme_check.yaml`) runs gscan and rebuilds the theme,
failing if the committed build output differs. Deploy Website calls it
first, so a theme change with stale build output or a fatal gscan error
blocks the deploy. After any CSS/JS change, run `npm run build` and
commit the rebuilt files with the source change.

Upstream Edition changes are ported by hand (there is no upstream remote
or shared history); compare against https://github.com/TryGhost/Edition.

## Cloudflare, CSP and page libraries

Cloudflare sits in front of GitHub Pages. `docs/cloudflare.md` describes
the apex configuration and who owns which part.
`scripts/cloudflare-snapshot.sh` (read-only) refreshes
`docs/cloudflare-state.json`, so drift shows up in `git diff`. The
response-header rules, including this site's Content-Security-Policy,
live in **dunnkers/secretary's Terraform**, not here: change them by PR
there, never in the dashboard.

The CSP allows scripts only from `'self'`, plus Cloudflare's analytics
beacon. So:

- No inline `<script>` and no `on*=` attributes, either in the theme or in
  a post's code injection. Put the code in a file. JSON-LD
  (`type="application/ld+json"`) is fine.
- To use a library on a page, vendor it rather than linking a CDN:
  `scripts/vendor.sh <name>@<exact-version> <paths in package…>` copies
  the files unchanged into the theme at `assets/vendor/<name>@<version>/`.
  Reference them from the post's code injection as
  `/assets/vendor/<name>@<version>/…`. Page-specific glue code goes in
  `assets/page-scripts/<name>.<n>.js`. For example, the KaTeX post uses
  `render-math.1.js`.
- These live in the theme, not `content/files/`, because Ghost serves
  `.js`/`.css` under `/content/files` as `text/plain` with `nosniff`, and
  browsers then refuse to run them.
- `/assets/*` is cached for a year at Cloudflare and in browsers, so
  vendored files and page scripts are immutable. Vendor a new version,
  or add `<name>.<n+1>.js`, never edit in place. `scripts/vendor.sh` may
  add *new* files to an existing version folder (it refuses to overwrite).
- The site follows the system light/dark setting (`prefers-color-scheme`),
  so a library stylesheet with a light look needs a dark counterpart,
  each `<link>` carrying `media="(prefers-color-scheme: light|dark)"`. For
  example, `pyspark-bucketmap` pairs Prism's `prism.min.css` with
  `prism-tomorrow.min.css`.
- `npm run build` copies both folders into `static/assets/` after the gssg
  crawl. That way files a library loads at runtime (code-split chunks,
  WASM) ship even though wget never saw them.
- External APIs (`connect-src`), new iframe hosts (`frame-src`) and
  WebAssembly (`'wasm-unsafe-eval'`) do need a CSP change. See
  `docs/cloudflare.md`.

## Local Ghost instance

A Ghost Docker container runs locally for content editing and as the
source `gssg` crawls at build time. `content/data/ghost-local.db` is the
live content database, checked into this repo — treat it as real user
data, not a fixture (do not read or write it directly, e.g. via `sqlite3`;
go through the Admin API instead, see below).

## Ghost Admin API

The API keys live in the macOS keychain, not in a `.env` file (there is
none any more). Run `source scripts/ghost-env.sh` from the repo root (in
the same shell invocation as whatever uses them, chained with `&&`; it
returns non-zero if a key is missing) to export:

- `ADMIN_API_KEY` — format `<key_id>:<hex_secret>`, used to sign a JWT
- `CONTENT_API_KEY` — read-only Content API key
- `API_URL` — the local Ghost instance, defaulting to
  `http://localhost:2368` in `scripts/ghost-env.sh` (not secret; an
  `API_URL` already exported in your shell wins)

Never print the key values (check presence with `${VAR:+set}` only);
`scripts/ghost-env.sh` documents the keychain item names and how to
re-store a key.

To call the Admin API, write and run a throwaway Node script (Node 26 in
this environment has built-in `fetch`/`FormData`/`crypto`, no deps
needed) that:

1. Reads `ADMIN_API_KEY` / `API_URL` from `process.env` (run it after
   `source scripts/ghost-env.sh`) — never prints or echoes the raw
   key/secret.
2. Builds an Admin API JWT: split `ADMIN_API_KEY` on `:` into `keyId` /
   `keySecret`; HS256-sign `{iat, exp: iat+300, aud: "/admin/"}` with
   `Buffer.from(keySecret, "hex")`, header `{alg: "HS256", typ: "JWT", kid: keyId}`;
   send as `Authorization: Ghost <token>`.
3. Hits `${API_URL}/ghost/api/admin/...` — e.g. `POST /images/upload/`
   (multipart `FormData` with `file` + `purpose=image`) to upload media,
   or `PUT /posts/:id/` (with the post's current `updated_at` for
   optimistic locking) to update fields like `feature_image`.

Used this way on 2026-09-08 to migrate 4 posts off external Unsplash
feature images onto Ghost's own local media pipeline (so responsive
`srcset`/on-demand resizing applies) — see git history for
`scripts/migrate-feature-images.js`-style usage if a similar migration
comes up again. Also used to swap a giant in-body GIF for a native Ghost
`video` lexical card (mp4/webm + poster) — see the `video` node schema on
an existing post (e.g. `python-devcontainer-with-uv`) via
`GET /posts/?filter=slug:<slug>&formats=lexical` before constructing a new
one from scratch, since its fields (`fileName`, `mimeType`, `duration`,
`thumbnailSrc`, `cardWidth`, `loop`, ...) aren't documented in the public
Admin API docs.

If a PUT to `/posts/:id/` (even a single trivial field) fails with `500
Database error, cannot edit post` / `attempt to write a readonly
database`, this is *not* caused by the request — it's the local Ghost
container's SQLite connection wedged, most likely a stale lock from
the container's bind-mount filesystem. Do **not** attempt to diagnose or
fix this by touching `ghost-local.db` directly (not even read-only
`PRAGMA`/`sqlite3` checks via `container exec`) — go through the Admin API
only, always. The fix is to restart the container, then retry the same
Admin API request — no data is lost, this just resets the DB connection.
The container runs under Apple's `container` CLI (id `ghost`; see
`scripts/ghost-container.sh`), not Docker:
`container stop ghost && container start ghost`. The error can also
surface as `UPDATE_RELATION` / "Unable to update nested relation"; the
container log (`container logs ghost`) then shows the readonly-database
cause.

## Build pipeline

`npm run build` (in this repo) runs `gssg` against the local Ghost
container, then `scripts/fix-content-images.js` rewrites in-body
`<img>` tags lacking `srcset` to use Ghost's already-generated
`content/images/size/wNNN/...` variants, copying any variant into
`static/` that only exists in the source `content/images/size/` tree
(gssg only downloads sizes it actually saw referenced during its own
crawl, so a width introduced after that crawl needs an explicit copy —
see the `ensureStaticCopy` function). `scripts/add-image-dimensions.js`
runs right after it, adding explicit `width`/`height` to any `<img>`
still missing them (theme-rendered header/feed images, since Ghost's
handlebars API exposes no intrinsic dimensions for those).
`scripts/check-external-images.js` runs before those and fails the build
(and so the deploy) if any page loads an image from another host, which
the CSP's `img-src 'self' data:` would block. The usual culprit is Ghost's
built-in Unsplash picker, which hot-links `images.unsplash.com`. Fix it
with `source scripts/ghost-env.sh && node scripts/import-external-images.js --fix`:
it downloads each external image found in posts, pages, tags, users or
settings, uploads it through the Admin API and rewrites the reference
(run without `--fix` to only list them), then commit the DB and images.
`scripts/stamp-build-info.js` runs last and appends `repo@commit` (from
`GITHUB_SHA`/`GITHUB_REPOSITORY`, else git) to the footer year's "Website
last built" tooltip; the theme itself only knows the build time.

### Upstream CLS bug: native video cards (fix shipped by ghost:6.73.0)

Posts using Ghost's native video card (`kg-video-card`) have a real,
reproducible ~0.17-0.19 CLS shift on slow connections — confirmed via
Lighthouse CLI run locally with unlighthouse's exact throttling config
(150ms RTT, 1.6Mbps), then root-caused with Puppeteer + real CDP network
throttling + a `ResizeObserver` on the `<video>` element: it renders at
0 height for ~3.6s, then snaps to its correct aspect-ratio height,
shoving all content below (footer, related-posts) down.

Root cause: Ghost core's `.kg-video-container{height:0}` (in
`/public/cards.min.css`) has no `padding-bottom` aspect-ratio fallback —
the correct height only ever gets set by `cards.min.js` at runtime, and
that used to depend on fetching a placeholder poster image from a
third-party host (`img.spacergif.org`), which needs its own DNS+TLS
handshake and is slow under throttling. This is **not** fixable in this
theme or repo — it's a Ghost core (`@tryghost/kg-default-cards`) issue.

It's already fixed upstream — TryGhost/Ghost#29833 (merged 2026-08-10,
for privacy reasons: that third-party request leaked visitor IP/UA with
no consent) replaces the spacer-gif poster with an inline `data:` URI,
which as a side effect removes the slow network dependency causing this
CLS. But as of 2026-09-08 it has **not shipped in any released Ghost
version** — checked `@tryghost/kg-default-cards` on npm (latest 10.3.5,
published 2026-07-17, predates the fix) and the actual bundled code in
`ghost:6.62.0` (latest Docker tag as of this writing) still ships the
old `spacergif.org` version. Re-check whether a Ghost upgrade past this
point picks up the fix before spending more time on it — bumping the
pinned Ghost image version (see the `python-devcontainer-with-uv`-era
image bump in git history) should resolve it automatically once it
lands in a release, no theme/build changes needed.

Update 2026-10-29: bumped to `ghost:6.73.0`; its served
`/public/cards.min.js` no longer references `spacergif.org`, so the fix
has shipped. CLS on video-card posts has not been re-measured since.

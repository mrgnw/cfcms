# 0006. Image masters are the original bytes in a separate SQLite file; publish derives variants once and stores them in R2

Status: proposed · 2026-12-20 · supersedes the Storage, Preview and Publish parts of [0005](0005-post-images-paste-and-drop.md) · related [0003](0003-bluesky-content-model-and-media.md), [#16](https://github.com/mrgnw/cfcms/issues/16), [#22](https://github.com/mrgnw/cfcms/issues/22)

## Context

ADR 0005 stores pasted images as files in the blog checkout and commits them. The owner's direction is different: image bytes live in SQLite, not in the checkout. The first idea was one AVIF master per image, variants generated at publish, extra compression on the image tables, and a cache so publish does not rebuild every variant each time, possibly in Cloudflare R2.

Facts from the code that constrain the design:

- `backup.ts` copies the whole main database with `VACUUM INTO` to `.cms/cms-backup.db` in the blog checkout, commits it and pushes it every day. The file is 0.96 MB today.
- `site-text.ts` reads each `src/posts/<slug>.svx` back and compares its body, byte for byte, with the published revision. A difference is treated as an edit made on the site. So publish cannot rewrite image Markdown into other markup inside the `.svx`.
- Publish re-renders every live post on each run and commits `src/posts` as a whole. The blog build is the gate. A failed build restores the snapshot.
- The blog's post column is 560 CSS px wide on desktop and 343 on a phone (`mdsvex.config.js` in the blog). The blog already runs its own Markdown plugin (`remark-icons.js`), and publish commits what it writes.
- The `images-server` branch has upload validation, a preview route, a reference extractor and a missing-image publish gate. It is not merged, and no hashed image exists in the blog checkout yet.
- cfcms runs on Node 24 on a Mac mini (M4 Pro, 24 GB). `node:sqlite` is synchronous and reads a BLOB whole; it has no incremental BLOB API.

## Evidence

Measured with `analysis/image_pipeline_bench.py` and `analysis/mdsvex_img_probe.mjs`, which are not committed with this record (sharp 0.35.6, libvips 8.18.8, libaom 3.15.3) on the Mac mini. The machine had a load average of 5 to 11 during the runs, so times are upper estimates.

| Question | Result |
|-|-|
| Encode the proposed outputs (560 and 1120 AVIF, 1120 JPEG) from one image | 12 MP JPEG: 0.56 to 0.85 s, 236 MB peak memory. 48 MP JPEG: 1.3 s, 257 MB. Screenshots: 0.07 to 0.45 s |
| Full-size AVIF master from a 12 MP JPEG | q80: 98 to 99% of the JPEG's size. q90: 117%. Lossless: 10 times the size. 2.3 to 3.9 s and 483 MB per image |
| Full-size AVIF master from a 6 MP JPEG | q80: 70%. q90: 86%. Lossless: 8 times |
| Full-size AVIF master from a PNG screenshot | q80: 10 to 22%. Lossless: 70 to 118% |
| Full-size AVIF master, 48 MP worst case (noise) | 61 s, 916 MB. Lossless: 24 s, 1.3 GB |
| Generation loss: 1120 AVIF made from an AVIF q80 master instead of the original | Photos: SSIM within ±0.002. Screenshots: SSIM lower by 0.001 to 0.005, PSNR lower by 0.2 to 0.7 dB |
| 1120 AVIF q60 against 1120 mozjpeg q80 | 65 to 90% of the bytes, with higher SSIM on all five test images. AVIF q50 is half the bytes but below the JPEG's SSIM on photos |
| zlib level 9 and zstd level 19 on image bytes | JPEG 99.1%, AVIF 100.0%, WebP 100.0%, PNG 99.7 to 100.0%, GIF 99.3% of the original size |
| 601 BLOBs (287 MB) in one SQLite file | File is 0.1% larger than the payload. In the quiet runs a 10 MB BLOB reads in about 2 ms and listing metadata for 601 rows takes about 1 ms |
| The same BLOBs in the main database | `VACUUM INTO` writes a 278 MB backup file. After a 10 MB insert the WAL file stays at 11 MB |
| Animated GIF or WebP through `sharp().avif()` | Output has one frame. The sharp docs say "AVIF image sequences are not supported" |
| sharp prebuilt binary, wider formats | AVIF encodes at 10 and 12 bit. A gain-map JPEG is detected (`gainMap` in metadata). JPEG XL output is not available |
| mdsvex 0.12.8 with a rehype plugin | Markdown and reference-style images arrive as `img` elements and can be replaced. Raw HTML `<img>` arrives as an opaque `raw` node |

Read in the documentation (fetched 2026-12-20):

- GitHub warns above 50 MiB per file and blocks files above 100 MiB ([docs](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)).
- R2: 10 GB-month storage, 1 million Class A and 10 million Class B operations free each month; egress free; storage is $0.015 per GB-month, rising to $0.0185 in 2027. `ListObjects` and `PutObject` are Class A, `GetObject` and `HeadObject` are Class B, `DeleteObject` is free ([pricing](https://developers.cloudflare.com/r2/pricing/)). Reads, writes and listings are strongly consistent ([consistency](https://developers.cloudflare.com/r2/reference/consistency/)). `PutObject` with `If-None-Match: *` is an atomic create-only write ([conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)). A single PUT takes up to 5 GiB.
- A bucket on a custom domain uses the Cloudflare cache; AVIF, JPG, PNG, GIF and WebP are cached by default. The `r2.dev` address is rate-limited and for development only ([public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)). R2 tokens can be limited to Object Read & Write on named buckets ([tokens](https://developers.cloudflare.com/r2/api/tokens/)).
- Workers Static Assets: 20,000 files per version on the free plan, 100,000 on paid, 25 MiB per file ([limits](https://developers.cloudflare.com/workers/platform/limits/)).
- Cloudflare Images transformations: 5,000 unique transformations a month free, then new ones fail with error 9422 on the free plan or cost $0.50 per 1,000 on the paid plan. Format and quality do not count toward uniqueness. AVIF output is limited to 1,200 px. AVIF input needs an Enterprise plan ([pricing](https://developers.cloudflare.com/images/pricing/), [limits](https://developers.cloudflare.com/images/get-started/limits/)).
- SQLite: a BLOB can be up to 1 GB by default ([limits](https://www.sqlite.org/limits.html)). In SQLite's own 2011 test with 4096-byte pages, separate files read faster than the database from 100 KB per BLOB, and twice as fast at 1 MB. It recommends 8192 or 16384-byte pages for large BLOBs ([internal versus external BLOBs](https://www.sqlite.org/intern-v-extern-blob.html)).
- sharp is Apache-2.0. Its prebuilt binaries bundle libvips, libheif (LGPL-3.0) and libaom (BSD-2-Clause plus the AOM patent licence) as separate shared libraries. They decode no HEIC ([install](https://sharp.pixelplumbing.com/install/), [third-party notices](https://github.com/lovell/sharp-libvips/blob/main/THIRD-PARTY-NOTICES.md)). All metadata is removed from output by default.
- Browser support: AVIF 96.6%, WebP 97.2% ([caniuse data](https://github.com/Fyrd/caniuse/blob/main/features-json/avif.json)).

## Decision

### Master

- The master is the uploaded file, byte for byte. It is never re-encoded.
- Its name stays `<first 16 hex of sha256>.<ext>` as in ADR 0005, so the body reference `![alt](/img/<name>)` and the editor slice do not change. The full sha256 is stored too. A name that exists with a different sha256 fails the upload.
- Accepted types stay JPEG, PNG, WebP, GIF and AVIF, detected from magic bytes. SVG and HEIC are rejected with a reason.
- Upload also runs a sharp probe: read metadata with `limitInputPixels` 50,000,000 and `failOn: 'error'`, then decode to a 64 px thumbnail that is thrown away (1 to 66 ms measured). A file that fails is rejected. The probe records width and height after EXIF orientation, frame count and alpha.
- Masters keep their EXIF, including location. They are never served publicly, except animated files (see below).

### SQLite store

- A separate database file, `images.db`, in the directory of `BLOG_CMS_DB`. It has its own connection. It is not attached to the main database, and no transaction spans both.
- One table. The BLOB is the last column so metadata reads do not follow overflow pages.

```sql
CREATE TABLE images (
	name TEXT PRIMARY KEY,
	sha256 TEXT NOT NULL UNIQUE,
	bytes INTEGER NOT NULL,
	width INTEGER NOT NULL,
	height INTEGER NOT NULL,
	frames INTEGER NOT NULL,
	has_alpha INTEGER NOT NULL,
	created_at TEXT NOT NULL,
	data BLOB NOT NULL
) STRICT;
```

- `PRAGMA page_size = 16384` at creation, following SQLite's advice for large BLOBs. The journal mode stays at the default rollback journal: one synchronous connection in one process gains nothing from WAL, and WAL writes each BLOB twice.
- Files would read faster than SQLite at these sizes. It does not matter here: a master is read only for preview and for deriving, and a 10 MB read takes about 2 ms.
- No compression of BLOBs. The measurement above shows at most 0.9% saved.
- Bounds: 10 MB per image (ADR 0005), 50 megapixels, and 8 GiB of masters in total. An upload over a bound fails with a reason and writes nothing.
- Upload no longer takes the checkout lock, because it no longer touches the checkout.
- `GET /img/<name>` in the CMS serves the master from `images.db` with the same name check and headers as today.
- Revisions and versions hold only the reference text. Image bytes never enter revision history.

### Derived outputs (recipe 1)

- From each still image: AVIF at 560 and 1120 px wide (quality 60, effort 4) and one fallback at 1120 px. The fallback is mozjpeg quality 80, or PNG when the master has alpha.
- A width larger than the master is replaced by the master's width. Duplicate widths collapse.
- Every output is auto-oriented from EXIF, converted to 8-bit sRGB and written without metadata.
- An animated master (more than one frame) is published unchanged as one object. It gets no variants.
- The widths come from the blog's column: 560 px at 1x and 1120 px at 2x desktop and 3x phone. WebP is not produced; it would reach 0.6% more browsers than AVIF does.

### Where outputs live and how they are cached

- Outputs live in an R2 bucket served through a custom domain. The key is the cache key: `r<recipe>/<hash16>/<width>.<format>`, and `r<recipe>/<hash16>/orig.<ext>` for animated files.
- Objects are written with `If-None-Match: *`, their content type, and `Cache-Control: public, max-age=31536000, immutable`. A key is never overwritten.
- The bucket listing is the cache index. cfcms keeps no table of outputs and no local copy of them. An output that is missing is derived again from the master.
- cfcms talks to R2 through the S3 API with `aws4fetch` (MIT, no dependencies). Environment: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_IMAGE_BUCKET`, `R2_ORIGINALS_BUCKET`, `BLOG_IMAGE_BASE_URL`. The token has Object Read & Write on those two buckets only. Secrets are never logged.
- The store sits behind a two-method interface (`list(prefix)`, `putIfAbsent(key, bytes, contentType)`) with an in-memory implementation for checks.

### Publish

Before the existing snapshot, render, build, commit and push:

1. Collect image references from every post in the live set. A raw HTML `<img>` that points at `/img/<name>` fails the publish and names the post; images must use Markdown syntax.
2. Every referenced name must exist in `images.db`. A missing one fails the publish and names the post and image (the gate from `images-server`, pointed at SQLite and widened from staged posts to the live set).
3. List `r<active recipe>/` in the bucket. The required keys minus the listed keys are the work.
4. Derive and upload the missing outputs, one image at a time. Any failure stops the publish here.
5. Write `src/posts/images.json` in the checkout, inside the snapshot. It joins the publish commit through the `src/posts` path.

```json
{
	"0123456789abcdef.jpg": {
		"width": 1120,
		"height": 840,
		"src": "https://img.example.com/r1/0123456789abcdef/1120.jpg",
		"sources": [
			{ "type": "image/avif", "srcset": "https://img.example.com/r1/0123456789abcdef/560.avif 560w, https://img.example.com/r1/0123456789abcdef/1120.avif 1120w" }
		]
	}
}
```

- The `.svx` body is unchanged, so `site-text.ts` keeps working.
- No half-published state: objects are only added, and nothing refers to a new object until the commit is pushed. A failure in steps 1 to 4 happens before the checkout is touched. A build failure restores the snapshot as today. Objects left by a failed run are reused by the next run.
- Bounds per publish: at most 50 images derived, at most 20 listing pages (20,000 objects), 30 s per R2 request, 3 attempts, one request at a time. Exceeding a bound fails the publish with a reason.
- Without R2 configuration, upload and preview work. Publishing a live set that references an image fails with "image store is not configured".

### Blog change

- One rehype plugin in the blog reads `src/posts/images.json`. It replaces an `img` whose `src` is a manifest key with `<picture>`, the manifest's `<source>` elements, and an `<img>` carrying `src`, `width`, `height`, the alt text, `loading="lazy"` and `decoding="async"`. The blog owns `sizes`, because it owns the layout.
- A `src` that matches the hashed name pattern and is missing from the manifest throws, which fails the build gate. Other `/img/` paths (the blog's own static files) are left alone.
- The blog's CSS already sets `max-width: 100%; height: auto` on images, so width and height attributes only reserve space.
- Alt text stays in the Markdown and is carried through. The plugin must escape `"`, `{` and `}` in it.

### Recipe change, backup and garbage collection

- The active recipe number is a value in the main database's `meta` table. A new recipe is added in code beside the active one. A "Rebuild images" action uploads the new recipe's outputs for every referenced image, then switches the active number in one write. The old prefix is deleted no sooner than 30 days later.
- Masters are copied to a private bucket as `originals/<sha256>` with the same list-then-put reconcile, on the daily backup tick. The Publish view shows the count not yet copied. A restore command rebuilds `images.db` from the bucket.
- Unreferenced images are removed only by an explicit action that first lists what it would delete. An image is unreferenced when no current post, version, revision or published revision mentions its name and it is older than 30 days. The action deletes the row, the derived objects and the copy of the master.

## Alternatives

- **AVIF as the only master.** Rejected. It saves little or nothing on photos at a quality worth keeping (70 to 117% of the JPEG), costs 2 to 4 s and 483 MB per 12 MP upload (61 s at 48 MP in the worst case), drops animation, and cannot be undone: whatever the encoder settings discard is gone from every later recipe. Generation loss itself measured small; it is not the reason. A lossless AVIF master is 8 to 10 times larger than the JPEG it came from.
- **BLOBs in the main database.** Rejected. The daily backup would commit a file the size of all images to the blog repository; at 600 images it is over GitHub's 100 MiB block, and before that every backup commit adds the whole file to history.
- **Compressing the image table.** Rejected: 0 to 0.9% saved.
- **Rewriting image Markdown into `<picture>` inside the `.svx` at publish.** Rejected. `site-text.ts` would report every post with an image as edited on the site.
- **Committing derived files to the blog repository (Workers Static Assets).** Fits the limits (about 1,800 files), needs no credentials, and keeps one deploy unit. Rejected: it contradicts the owner's direction and #16, adds about 0.2 GB to the repository, and adds that again on every recipe change, permanently.
- **Cloudflare Images transformations on demand.** No encoder, no recipe and no rebuild, and free at this size. Rejected: the source must be publicly fetchable, which exposes EXIF unless masters are rewritten on upload; anyone can request new sizes on the zone and use up the 5,000 monthly transformations, after which images in new posts fail; AVIF output stops at 1,200 px; the blog would depend on a metered service at read time.
- **Serving outputs through the blog Worker with an R2 binding.** Same-origin URLs, but every image request invokes the Worker (100,000 requests a day on the free plan) unless the Worker adds its own caching. Deferred to #19; the keys would not change.
- **A local table or directory of derived outputs.** Rejected for now. It would save re-encoding after a lost bucket (under 10 minutes for 600 images) at the price of a second copy that can disagree with the bucket.
- **`@jsquash/avif` (WebAssembly) or the `avifenc` command.** Rejected. jSquash encodes on one thread by default and needs separate packages to decode and resize; `avifenc` would be a system dependency and one subprocess per output. Neither was benchmarked. sharp does decode, orient, resize and encode in one library.
- **A WebP middle tier.** Rejected: three more files per image for 0.6% of browsers.

## Consequences

- The blog needs one plugin before the first post with an image is published. The plugin is a no-op while the manifest is absent, so it can ship first.
- cfcms gains its first native dependency (sharp) and its first cloud credentials.
- Publish needs R2 to be reachable when the live set contains images. If R2 is down, publish fails before any change and the site keeps serving what is cached.
- Until the backup slice ships, `images.db` exists only on the Mac mini.
- Wide-gamut colour and HDR gain maps are flattened to 8-bit sRGB in recipe 1. The masters keep them, so a later recipe can use them.
- An animated file is published with whatever metadata it carries.
- The Markdown twin that the blog serves keeps `/img/<name>`, which does not resolve on the blog. A redirect can be added if a reader needs it.
- Images reach the public bucket at publish, not at upload. A draft's images are not public.
- ADR 0003 stores Bluesky images in the checkout. It should store them through the same upload function; that change is not decided here.
- For #22: a stored post's asset references are its manifest entries, and the images are already in Cloudflare storage. Both publish targets use the same image URLs.

## Cost and limits for 200 posts with 3 images each

| Item | Number |
|-|-|
| Masters in `images.db` | 600 images. About 1.2 GB at 2 MB each; 6 GB if every image is at the 10 MB limit |
| Derived objects | 1,800. About 100 to 420 KB per image, about 0.2 GB in total |
| R2 storage | 1.4 GB typical, 6.2 GB worst case, under the 10 GB free tier. Past it: $0.0185 per GB-month |
| R2 operations | About 2 listings and 9 uploads per published post with new images. A full rebuild is 1,800 uploads. Free tier is 1 million a month |
| R2 reads | Only on a cache miss; objects are cached for a year. Free tier is 10 million a month |
| Encode time | 0.1 to 0.9 s per image. A full rebuild of 600 images takes under 10 minutes |
| Encode memory | About 260 MB peak for JPEG input up to 48 MP. Not measured for a 50 MP PNG |
| Main database backup in git | Unchanged at about 1 MB |

Not verified:

- No request was made to R2. Create-only writes, listing and custom-domain caching are from the documentation.
- The photo samples are web-recompressed JPEGs (0.14 bytes per pixel). Savings of an AVIF master on camera originals were not measured.
- SQLite timings varied tenfold between runs because of machine load. Page size and journal mode were chosen from the documentation and by reasoning, not by the benchmark.
- Quality was judged by SSIM and PSNR on five images, not by eye.
- sharp was installed with npm in a scratch directory, not with pnpm in this repository, and not on Linux.
- The mdsvex check ran against mdsvex 0.12.8 outside the blog. The plugin is not written.
- That `morganwill.com` is a Cloudflare zone in the same account is inferred from the blog's Worker custom domain.

## Implementation slices

Each is sized for one agent. Slices 1 to 4 deliver a published image; 4 can run in parallel with 1 to 3.

1. **Store.** `images.db`, the sharp probe, and the bounds. Move upload, preview and the missing-image gate from the checkout to SQLite; drop the checkout lock from upload and `static/img` from the commit paths. Keep the upload validation, magic bytes, name pattern and reference extractor from `images-server`, with their checks.
2. **Recipe.** Pure functions: outputs for a master (widths, formats, bytes), object keys, and manifest entries. Checks cover orientation, alpha, narrow masters, animation and the 50 MP refusal.
3. **Publish.** The object-store interface with R2 and in-memory implementations; reconcile, upload and manifest steps in `publishLocked`; the raw-`<img>` refusal; the bounds. Checks use the in-memory store and cover a failed upload leaving the checkout untouched.
4. **Blog.** The rehype plugin with alt escaping, and a build that fails on a hashed name missing from the manifest. Owner task alongside: create the two buckets, the custom domain and the token.
5. **Backup.** Copy masters to the private bucket, show status in the Publish view, add the restore command.
6. **Garbage collection.** The dry-run listing and the delete action.
7. **Rebuild.** Only when a second recipe exists: the rebuild action and the active-recipe switch.
8. **Bluesky.** Point ADR 0003's image import at the store.

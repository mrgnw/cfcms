# 0005. Post images are uploaded by paste or drop and stored content-addressed in the blog checkout

Status: accepted, storage superseded by 0006 · 2026-12-20 · related [0003](0003-bluesky-content-model-and-media.md)

The Storage, Preview and Publish bullets are superseded by [0006](0006-image-storage-and-publish-pipeline.md).

## Context

Posts are Markdown with no way to add an image. The author wants to paste or drop an image into the editor and have it appear in the post and on the published blog. Two body editors exist (Milkdown, Aragonite). Publish renders into the blog checkout and commits chosen paths, so an image must live in that checkout to ship. ADR 0003 already puts Bluesky images there, content-addressed.

## Decision

- **Storage.** `<blog checkout>/static/img/<sha256-hex-first-16>.<ext>`. Same bytes, same file. Plain static files; the blog needs no code change.
- **Reference.** The editor inserts ordinary Markdown `![<alt>](/img/<hash>.<ext>)`. Alt text defaults to the cleaned file name stem and is edited as text.
- **Upload.** `POST /api/images`, `multipart/form-data`, one field `file`. Response `{url, name, bytes}`. Limits: 10 MB, one file per request. The type comes from magic bytes, never the client MIME or extension. Allowed: JPEG, PNG, WebP, GIF, AVIF. SVG is rejected (script risk). Failures return a plain reason; nothing is written.
- **Preview.** `GET /img/<name>` in the CMS serves the file from the checkout so the editor shows the image before publish. Name must match `^[0-9a-f]{16}\.(jpg|png|webp|gif|avif)$`; anything else is 404.
- **Publish.** `static/img` joins the committed paths. Publish fails before commit if a staged body references `/img/<name>` that is missing from the checkout.
- **Editors.** Both editors handle paste (`clipboardData.files`) and drop (`dataTransfer.files`) of image files, upload each, then insert the Markdown through the existing `insertMarkdown`. A failed upload inserts nothing and shows the reason. Drops of the existing `application/x-ref-md` type are unchanged.

## Alternatives

- Base64 data URIs in the body. Rejected: bloats the store, revisions and diffs.
- Store images in SQLite and publish them from there. Rejected: Publish already commits from the checkout; a second source of files adds a sync step.
- Cloudflare R2 or Images. Rejected for now: depends on the unfinished storage-target work (#16). Content-addressed names make a later move a rewrite of one prefix.
- Resize or re-encode on upload. Rejected for now: the author controls source files; bytes stay as given.

## Consequences

- The checkout grows by every image. Content addressing prevents duplicates; unreferenced images are not removed.
- An image is local until published. Unpublishing a post leaves its images.
- Alt text defaults are weak; accessibility depends on the author editing them.

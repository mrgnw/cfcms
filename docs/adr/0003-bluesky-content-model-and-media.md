# 0003. Bluesky threads import as ordinary Markdown with a source snapshot and copied images

Status: proposed · 2026-12-17 · feature record [docs/fdr/0001](../fdr/0001-bluesky-publishing.md)

## Context

An article made from a Bluesky thread must read as a normal blog article, stay readable when Bluesky is down, stay editable in the CMS, and be importable again without losing edits or creating a second article. cfcms keeps drafts in SQLite, reconciles concurrent changes as `versions` rows per writer, and publishes by rendering into the blog checkout.

## Decision

### Import

- `prepareBlueskyImport(url)` returns `{frontmatter, body, media, snapshot, warnings}` and writes nothing.
- It accepts only `bsky.app` post URLs whose author resolves to the approved @xcc.es DID. Anything else is rejected with a reason.
- The chain is the selected post's same-DID ancestors, then its descendants while exactly one same-DID direct reply exists. It stops at another author's post or at a fork (two or more same-DID direct replies). A fork or an unreadable post in the chain is returned as a warning that makes the article Needs review.
- Identity is the root post's AT URI. Source version is the ordered list of section URIs and CIDs.

### Content

- The body is ordinary CMS Markdown with no Bluesky-specific syntax. One section per post, in reading order: text, images with alt text, then a visible source link `[source](https://bsky.app/profile/<did>/post/<rkey>)`.
- Frontmatter adds `source: at://<did>/app.bsky.feed.post/<root-rkey>`. This is the lookup key that makes one article per thread.
- Link cards become titled links. A quoted post becomes a blockquote with a link. Video is not copied; it becomes a link to its post and a warning.
- The snapshot sidecar `content/bluesky/<root-rkey>.json` in the blog checkout records the source version and the fetched records for that import.

### Media

- Images are fetched from the author's PDS by blob CID and stored at `static/bsky/<blob-cid>.jpg` in the blog checkout. The path is content-addressed, so fetching again is a no-op.
- The publish snapshot and the publish commit include the article's images and its sidecar. A publish that lacks an image the body references fails before commit.
- An image that cannot be fetched leaves the draft saved with a warning and blocks Share from publishing it.

### Importing again

- Same section URIs and CIDs as the last import: no-op.
- Source changed and the article's current content hash equals the hash of the last import: a new revision with the new source, through the normal save path.
- Source changed and the author has edited since the last import: the import is stored as a `versions` row with writer `bluesky` and is resolved in the existing segment reconcile view. Nothing is overwritten without the author's choice.

## Alternatives

- A Bluesky-specific block format or embed. Rejected: the editor, renderer and blog would all need to know it, and the page would depend on Bluesky.
- Hotlinking images from the Bluesky CDN. Rejected: the article breaks when Bluesky or the CDN is down or the post is deleted.
- Storing the source snapshot only in SQLite. Rejected: the published commit would not show where the article came from, and the blog checkout would not be self-describing.
- A Bluesky-specific per-section merge UI. Rejected for now: the `versions` reconcile already handles "someone else changed this text".

## Consequences

- The blog renders imported articles with its existing template. No blog code change is required for text; images are plain static files.
- The checkout grows by every imported image. Content addressing prevents duplicates.
- Deleting or editing a post on Bluesky does not change the published article until the author imports again.
- Only JPEG image blobs are expected. A blob with another MIME type fails the import with a warning until this is extended.

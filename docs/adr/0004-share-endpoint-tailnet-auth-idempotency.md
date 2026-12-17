# 0004. Share endpoint: tailnet-only, scoped token, one operation per article version

Status: proposed · 2026-12-17 · feature record [docs/fdr/0001](../fdr/0001-bluesky-publishing.md)

## Context

An Apple Shortcut on iPhone or Mac sends a shared Bluesky post URL to cfcms, which publishes the article with no confirm step. cfcms has no authentication and is kept on a trusted network. A publish changes the public site, so the endpoint must not be reachable from the internet, must reject callers without the right credential, and must not publish twice when the Shortcut retries or the author shares the same thread again.

Unverified: what the iPhone and Mac Share Sheets pass to a Shortcut from the Bluesky app and from browsers, and a full publish through Cloudflare from this endpoint.

## Decision

### Exposure and auth

- The endpoint is served on a separate listener bound to the tailnet interface only (`*.skate-in.ts.net`). It is excluded from any public ingress or tunnel route.
- Requests carry `Authorization: Bearer <token>`. The token is scoped to this endpoint: it can request a publish and read publish status, nothing else. It is stored hashed and can be rotated without touching other credentials.
- `POST` creates or continues a publish request. `GET` returns the status of an operation. No other methods.

### Operations and idempotency

- One operation exists per article and source version (root AT URI plus the ordered section CIDs, ADR 0003). Sharing the same thread again, from any post in it, returns that operation.
- The request's retry key maps to that operation. A retry with the same key returns the same operation and never starts a second publish.
- `202 Accepted` means the article's pin (`{path, hash}`) and the operation are durable in SQLite. The response body is the operation id and status URL. Work continues after the response.
- States: `queued`, `pushed` (origin/main contains the publish commit SHA), `live` (production serves that revision). Until production confirms the revision, a pushed operation reads as "pushed, live unverified".
- Failures:
  - `422`: the input cannot become an article (not a `bsky.app` post URL, not the approved DID, unreadable thread). Nothing is written.
  - `409`: the article's head moved from the pin before publish, or the draft has unpublished CMS edits (FDR decision 4). The draft is kept and marked Needs review.
  - Build failure: the publish snapshot is restored, the operation is marked failed, and the draft stays saved.

### Status page

- `/publishing` in cfcms lists operations and shows one per article. It reads the same operation rows. It is on the CMS host, on the tailnet, not on the public blog.

## Alternatives

- A public endpoint behind Cloudflare Access. Rejected: it widens exposure for a one-person tool, and the Shortcut would have to carry Access service credentials.
- No token on the tailnet listener. Rejected: every tailnet device could publish to the public site.
- Idempotency on the retry key alone. Rejected: a new share of the same thread has a new key and would start a second publish.
- Push notifications for the outcome. Deferred: the Shortcut shows a one-time receipt and progress lives on `/publishing`.

## Consequences

- Share works only from devices on the tailnet.
- The Shortcut needs the token installed once per device.
- `live` depends on a production check that does not exist yet (issue #5). Until it does, the best state reached is "pushed, live unverified".
- A failed operation is continued by Try again or by sharing again; neither creates a second article.

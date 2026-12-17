# 0002. cfcms is the only publisher, and Share publishes one pinned article

Status: proposed · 2026-12-17 · feature record [docs/fdr/0001](../fdr/0001-bluesky-publishing.md)

## Context

Bluesky publishing adds a second way to start a publish: Share from an iPhone or Mac publishes one article with no confirm step. Two apps can publish the personal blog today. cfcms holds the checkout write lock, pins revisions (ADR 0001) and keeps a pushed-or-pending commit it can retry. blog-cms clears staging before it pushes, so a failed push loses what was staged. The personal blog editor still runs on blog-cms.

The existing publish ships the whole staged batch. Share must publish one article without shipping, unstaging or rescheduling anything else the writer has staged.

## Decision

- cfcms is the only runtime that publishes the personal blog. Before any Bluesky work ships, the personal blog editor moves from blog-cms to cfcms, and its database and blog checkout are verified on cfcms: drafts, revisions, staged set, schedules and published hashes match, and a manual publish from cfcms reaches origin/main. blog-cms stops publishing that blog.
- Add `publishOne({path, hash})` beside the batch selector in `publishLocked`. Both run under the checkout write lock and share the snapshot, render, build gate, commit, push and push-retry code. Only the selection of what goes out differs.
- `publishOne` publishes exactly the pinned revision. If the article's current content hash differs from the pin, it fails before writing anything (`409`, see ADR 0004).
- The rendered tree is the pinned article plus the last-published revision of every other article. Staged but unpublished revisions of other articles are not rendered.
- Staging, the staged set and pending schedules are left as they were. A pending schedule (ADR 0001) is not cancelled by `publishOne`; if its pins still match after the publish, it runs as planned.
- The same refusals as a pinned schedule apply: an earlier publish push is pending, or publish recovery awaits review. The article is not published and the operation records why.
- A build failure restores the publish snapshot, so the checkout is as it was before the run.

## Alternatives

- Publish from blog-cms, or from both apps. Rejected: two runtimes would race on the checkout, and blog-cms drops staging before a push that can fail.
- Stage the article and call the batch publish. Rejected: it ships whatever else is staged and cancels pending schedules.
- A separate single-article publish path. Rejected: it would duplicate snapshot, build, commit and push-retry code, which is where the safety work lives.

## Consequences

- The editor move is a prerequisite with its own verification, and blocks every later slice.
- Share cannot leak another article's unpublished edits to the site.
- A schedule whose batch includes the shared article at a different revision will fail its pin check and needs rescheduling, as today.
- One publish at a time across manual, scheduled and Share runs, because all take the same lock.

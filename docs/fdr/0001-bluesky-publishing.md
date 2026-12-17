# 0001. Publish Bluesky posts as blog articles

Status: proposed · 2026-12-17 · last reviewed 2026-12-17 · ADRs [0002](../adr/0002-cfcms-sole-publisher-publish-one.md), [0003](../adr/0003-bluesky-content-model-and-media.md), [0004](../adr/0004-share-endpoint-tailnet-auth-idempotency.md)

## Overview

The author turns an @xcc.es Bluesky post, or an uninterrupted chain of their own replies to it, into an article on the personal blog. They either prepare a draft in the CMS and publish when ready, or share the post from iPhone or Mac and it publishes on its own. Readers get a normal blog article that stays readable when Bluesky is down.

Not verified yet: what the iPhone and Mac Share Sheets pass to the Shortcut from the Bluesky app and from browsers, and a full publish through Cloudflare. The approved UI is the design preview `bluesky-publishing-fable-preview.html`; it is a reference, not a specification of pixels.

## Behavior

### One article per thread

- An article belongs to the first post of the chain. Sharing or preparing any post in the chain, from any device, any number of times, lands on the same article.
- The chain is the author's direct self-replies, in reading order. It stops at the first reply by another account; the author's later reply to that account stays out, and the draft says so.
- If the chain forks (two self-replies to the same post) or a post in it can't be read, the article is Needs review: saved as a draft, nothing published, one question in the CMS.

### States

Every surface (editor, CMS list, Share receipt, `/publishing`) uses the same state with the same words. Author-facing copy never says build, deploy, job, queue, record, URI, or shows raw error text.

| State | Sentence | Actions |
|-|-|-|
| Draft | Not on the blog. | Publish, Preview |
| Needs review | Saved as a draft. Nothing is live. One choice needed. | Review |
| Publishing | Received 14:02. You can leave. | Open status |
| Sent | Sent to the blog 14:03. Not confirmed live yet. | Open article, Check again |
| Live | On the blog since 14:04. | Open article, Unpublish |
| Live, edits not published | Readers see the 14:04 version. | Publish edits, Preview |
| Not published | Nothing went live. The draft is saved. | Try again, Open draft |
| Can't confirm | It may be live. Check the article. | Check again, Open article |

Sent and Can't confirm are separate from Live and Not published on purpose: unknown is not the same as safe. An article reaches Live only after production confirms that revision.

### Prepare in the CMS

- The New page has a From Bluesky block: a field for a `bsky.app` post link above a list of recent posts. A chain is one row. A post that already has an article shows that article's state and opens it.
- A pasted link to the middle of a chain resolves to the whole chain and says so: `Post 2 of 3, whole thread will be imported.` A link that is not an @xcc.es post disables Prepare and says why.
- Prepare opens the editor with the draft, focus on the title. The state cluster above the title reads `Draft · not on the blog` or, when live, the article address.
- Each post is one section with a source link to its Bluesky post. The source line expands to show what was imported, what was left out and why, and `Check source for changes`.
- Preview shows the reader page at phone width with a `Draft preview` band.
- Publish in the editor publishes this article only. Other staged changes and schedules are untouched.
- Importing again adds new posts at the end. If the author has not edited since the last import, the draft takes the new source. If they have, the new source arrives as a version to reconcile; nothing is replaced without a choice.

### Publish from iPhone or Mac

- The entry is the system Share button on a post. The action is a Shortcut named **Publish to Blog**. One tap; no confirm step. The author stays where they were.
- The Shortcut shows a one-time text receipt and nothing after it. No buttons, no later updates, no push notification.

| Situation | Receipt |
|-|-|
| New thread | Publish requested. "…" · 2 posts. Progress is on the Publishing page. |
| Thread not read yet | Publish requested. Details are on the Publishing page. |
| Already publishing | Already publishing. Received 40s ago. Nothing new was started. |
| Already live, nothing new | Already live. xcc.es/blog/… |
| Live, chain grew, no CMS edits since import | Publish requested. Adding 1 new post to "…". |
| Chain forks or a post can't be read | Needs review. Saved as a draft. Nothing is live. Two of your replies follow post 2; pick one in the CMS. |
| Draft or live article has unpublished CMS edits | Needs review. Saved as a draft. Nothing is live. This draft has edits in the CMS; review it there. |
| Not an @xcc.es post | Not your post. Nothing changed. |
| Blog unreachable | Couldn't reach the blog. Nothing was sent. Share again to retry. |

### Publishing page

- `/publishing` lists requests, attention first, and has one page per article. The author opens it from a Home Screen or Favorites bookmark; it is reachable on the tailnet only.
- Each page answers, in order: what happened, is anything live, what next. A progress line shows Received, Imported, Sent, Live. It updates in place.
- Fixed copy per failure:

| What failed | Is anything live? | Saved? | Next |
|-|-|-|-|
| Couldn't read the thread | No | Nothing | Try again |
| Couldn't copy 1 of 2 images | No | Draft, 1 image missing | Try again, Open draft |
| Publishing failed, new article | No | Draft | Try again, Open draft |
| Publishing failed, article was live | Yes, the earlier version | Draft with changes | Try again |
| No confirmation in time | Unknown | Yes | Check again, Open article |

- Try again and sharing the post again are the same action. Both continue the original request. Neither creates a second article.

### Lists

- CMS and Publishing list rows put the title on the left and actions on the right as unboxed glyphs, primary last. Each glyph has an accessible name and at least a 44px target.
- On phone width, rows carry state as a glyph with an accessible label. No decorative dots or visible status words in the row; the full state and recovery guidance are in the article or request page.

### Reader

- Same template, type and width as every other article. No post cards, avatars, handles or counts.
- Sections are separated by space. Each ends with a small source link to its Bluesky post; a single-post article has one source link. At 1024px and wider the link sits in the margin beside the section.
- Images are served by the blog with their alt text. Video is a link to its post.
- With Bluesky unreachable, all text and images render; only outbound links fail.

## Scenarios

1. **Single post with image, prepared in the CMS.** Prepare from the recent list. Draft shows one section and one image. Author previews and leaves. Days later the list shows the draft. Publish: Publishing, then Sent, then Live with the address.
2. **Share post 2 of a two-part chain.** Share, Publish to Blog. Receipt: `Publish requested. "…" · 2 posts.` The Publishing page later shows Live. The article has part 1 then part 2.
3. **Another account replies, then the author replies.** The article has the selected post only. The draft's source panel explains the left-out reply. Share publishes, because the chain is certain.
4. **Share again or retry.** While publishing: `Already publishing.` No second request. After a failure the Publishing page says nothing went live and the draft is saved; Try again or sharing again continues the same request.
5. **Reader on a phone.** Reads the article top to bottom, taps the source link under section 2, lands on that Bluesky post.
6. **Share an article with unpublished CMS edits.** Receipt: Needs review. Nothing is published. The editor shows what changed; the author publishes from the CMS.

## Design decisions

### 1. Publish only the uninterrupted self-reply chain

Decision: the article is the author's direct self-replies from the root, stopping at another author or at a fork. Why: it is the case the system can determine with certainty, so Share can publish without asking. Tradeoff: a thread the author continued after a conversation needs a second article or manual editing.

### 2. Share publishes with no confirm step

Decision: one tap publishes. Why: the post is already public, the action name states the intent, and Unpublish reverses it. Tradeoff: a mis-tap publishes; the receipt and Publishing page make that visible at once.

### 3. One-time receipt; progress on a web page; no notifications

Decision: the Shortcut shows a single text receipt. Progress, Try again and Open article live on `/publishing`. Fable proposed one outcome notification; it is deferred. Why: a Shortcut cannot update after it returns, and a notification channel is extra infrastructure for one author. Tradeoff: the author checks the page to learn the outcome.

### 4. Share on an article with unpublished CMS edits returns Needs review

Decision: Share does not publish when the draft has edits that are not live, or when the author edited after the last import and the source changed. It saves, says Needs review, and the author publishes from the CMS. Fable proposed publishing the edits. Why: Share is a phone gesture made while looking at Bluesky; the author cannot see the CMS edits at that moment, and publishing unseen text is the riskier failure. Tradeoff: one extra step when the edits were ready.

### 5. Live means production confirmed

Decision: a pushed publish reads as Sent until production serves that revision, and as Can't confirm if that check times out. Why: a push is not a deploy; reporting Live early would be wrong when the Cloudflare build fails. Tradeoff: depends on a production check that does not exist yet (cfcms issue #5).

### 6. Actions as unboxed glyphs on the right

Decision: list rows keep text on the left and glyph actions on the right. Why: the title is what the author scans; actions stay in a fixed column. Tradeoff: glyphs need accessible names and recognizable icons.

## Related

ADRs: [0001](../adr/0001-scheduled-publishing.md) (pinned publish, fail closed), [0002](../adr/0002-cfcms-sole-publisher-publish-one.md), [0003](../adr/0003-bluesky-content-model-and-media.md), [0004](../adr/0004-share-endpoint-tailnet-auth-idempotency.md).

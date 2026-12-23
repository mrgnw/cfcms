import { BLOG_BUILD_COMMAND } from '$app/env/private';
import { mainBranchError } from '#lib/branch.js';
import { renderPost } from '#lib/post-text.js';
import { parseFrontmatter } from '#lib/frontmatter.js';
import { renderSvx, svxSlug } from '#lib/svx.js';
import { isPending, statusOf } from '#lib/types.js';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { backupLockedCheckout } from './backup';
import { withCheckoutLock } from './checkout-lock';
import { getPostFilePath, getPostGitPath, initializeContentLocked, listPostsLocked, type Post } from './content';
import {
	cancelAllPending, clearStaged, getLastPublishedAt, getPublishedPosts, getRevisionByHash,
	getStagedRevisions, listStoredPosts, setExportedState
} from './db';
import { recordPublishedState } from './deploy-state';
import { commitPaths, getCurrentBranch, getHeadCommit, pushContent, retainPushCommit } from './git';
import { contentBaseDirectory, svxDirectory } from './paths';
import {
	defaultImageTarget, prepareImageManifest, renderManifest, type ImageTarget
} from './publish-images';
import { snapshotPublishTree } from './publish-snapshot';
import {
	assertPendingPublishTip, getPendingPublishPush, reconcilePublishedPush, setPendingPublishPush
} from './publish-push';
import { syncSiteTextLocked } from './site-text';
import {
	assertRecoveredPathsPreserved, finishPublicationReconciliation, getPublicationReconciliation
} from './publish-protection';

const svxGitDirectory = 'src/posts';
const imageManifestName = 'images.json';
// The blog build vendors icons used by posts here on first use (remark-icons.js in the blog repo).
const iconGitDirectory = 'src/lib/icons';

type CommandResult = {
	name: string;
	ok: boolean;
	status: number | null;
	durationMs: number;
	output: string;
};

const outputLimit = 20_000;
export { hasPendingPublishPush } from './publish-push';

export class PublishConflictError extends Error {
	readonly editedAfterStaging: string[];

	constructor(editedAfterStaging: string[]) {
		super(`Edited after staging; restage before publishing: ${editedAfterStaging.join(', ')}`);
		this.editedAfterStaging = editedAfterStaging;
	}
}

const runCommand = (name: string, command: string, cwd: string): Promise<CommandResult> =>
	new Promise((resolveResult) => {
		const startedAt = Date.now();
		let output = '';
		const child = spawn(command, { cwd, env: process.env, shell: true });

		const appendOutput = (chunk: Buffer) => {
			output = `${output}${chunk.toString()}`.slice(-outputLimit);
		};

		child.stdout.on('data', appendOutput);
		child.stderr.on('data', appendOutput);

	child.on('close', (status) => {
		resolveResult({
			name,
			ok: status === 0,
			status,
			durationMs: Date.now() - startedAt,
			output
		});
	});

	child.on('error', (caught) => {
		resolveResult({
			name,
			ok: false,
			status: null,
			durationMs: Date.now() - startedAt,
			output: caught.message
		});
	});
});

export type LiveEntry = {
	path: string;
	slug: string;
	title: string;
	frontmatter: string;
	body: string;
	contentHash: string;
};

const headEntry = (post: Post): LiveEntry => ({
	path: post.path,
	slug: post.slug,
	title: post.title,
	frontmatter: post.frontmatter,
	body: post.body,
	contentHash: post.contentHash
});

const publishedEntry = (post: Post, publishedHash: string): LiveEntry => {
	const revision = getRevisionByHash(post.path, publishedHash);
	if (!revision) throw new Error(`Published revision missing for ${post.path}; unstaged post cannot be re-rendered`);
	return {
		path: post.path,
		slug: svxSlug(post.path, revision.frontmatter),
		title: parseFrontmatter(revision.frontmatter).title,
		frontmatter: revision.frontmatter,
		body: revision.body,
		contentHash: publishedHash
	};
};

export const buildLiveSet = (
	posts: Post[],
	published: Record<string, { hash: string }>,
	staged: Set<string>
): LiveEntry[] => {
	const entries: LiveEntry[] = [];
	for (const post of posts) {
		const status = statusOf(post);
		const isStaged = staged.has(post.path);
		if (isStaged && (status === 'ready' || status === 'changed')) entries.push(headEntry(post));
		else if (isStaged && (status === 'unpublish' || status === 'delete')) continue;
		else if (published[post.path]) entries.push(publishedEntry(post, published[post.path].hash));
	}

	const bySlug = new Map<string, string>();
	for (const entry of entries) {
		const other = bySlug.get(entry.slug);
		if (other) throw new Error(`Slug ${entry.slug} is used by both ${other} and ${entry.path}`);
		bySlug.set(entry.slug, entry.path);
	}
	return entries;
};

const renderSvxDirectory = async (entries: LiveEntry[]) => {
	await mkdir(svxDirectory, { recursive: true });
	const wanted = new Set(entries.map((entry) => `${entry.slug}.svx`));
	for (const name of await readdir(svxDirectory)) {
		if (name.endsWith('.svx') && !wanted.has(name)) await unlink(resolve(svxDirectory, name));
	}
	for (const entry of entries) {
		await writeFile(resolve(svxDirectory, `${entry.slug}.svx`), renderSvx(entry.frontmatter, entry.body), 'utf8');
	}
};

const writeImageManifest = async (manifest: Awaited<ReturnType<typeof prepareImageManifest>>) => {
	const path = resolve(svxDirectory, imageManifestName);
	if (!manifest && !existsSync(path)) return;
	await writeFile(path, renderManifest(manifest ?? {}), 'utf8');
};

type PendingExport = { path: string; hash: string | null; mtimeMs: number | null };

const renderBoundary = async (posts: Post[]) => {
	const exports: PendingExport[] = [];

	for (const post of posts) {
		const filePath = getPostFilePath(post.path);
		if (post.deployStatus === 'ready' || post.deployStatus === 'changed') {
			await mkdir(dirname(filePath), { recursive: true });
			await writeFile(filePath, renderPost(post.frontmatter, post.body), 'utf8');
			const meta = await stat(filePath);
			exports.push({ path: post.path, hash: post.contentHash, mtimeMs: meta.mtimeMs });
		} else if (post.deployStatus === 'delete' || post.deployStatus === 'unpublish') {
			await unlink(filePath).catch((caught: NodeJS.ErrnoException) => {
				if (caught.code !== 'ENOENT') throw caught;
			});
			exports.push({ path: post.path, hash: null, mtimeMs: null });
		}
	}

	return exports;
};

const pushPublishedCommit = async () => {
	const pending = getPendingPublishPush();
	if (!pending) throw new Error('The captured publish commit is unavailable');
	await retainPushCommit('publication', pending);
	const tip = await assertPendingPublishTip();
	if (!tip) throw new Error('The captured publish commit is unavailable');
	const push = await pushContent(tip);
	if (push.ok) {
		setPendingPublishPush(null);
		if (await getHeadCommit() === tip) await backupLockedCheckout().catch(() => undefined);
	}
	return push.ok ? push : {
		...push,
		output: `Committed but not pushed; publish again to retry the push.\n${push.output}`
	};
};

export class PinnedBatchError extends Error {}

export type PinnedRevision = { path: string; hash: string };

export const pinMismatch = (pins: PinnedRevision[], going: PinnedRevision[], editedAfterStaging: string[]) => {
	const pinned = new Map(pins.map((pin) => [pin.path, pin.hash]));
	const goingPaths = new Set(going.map((post) => post.path));
	const changed = going.filter((post) => pinned.has(post.path) && pinned.get(post.path) !== post.hash);
	const missing = pins.filter((pin) => !goingPaths.has(pin.path));
	const added = going.filter((post) => !pinned.has(post.path));
	if (!changed.length && !missing.length && !added.length) return null;
	return [
		changed.length ? `restaged with different text: ${changed.map((post) => post.path).join(', ')}` : '',
		missing.length ? `no longer staged at the scheduled revision: ${missing.map((pin) => pin.path).join(', ')}` : '',
		added.length ? `staged after scheduling: ${added.map((post) => post.path).join(', ')}` : '',
		editedAfterStaging.length ? `edited after staging: ${editedAfterStaging.join(', ')}` : ''
	].filter(Boolean).join('; ');
};

export type PublishOptions = { imageTarget?: ImageTarget | null };

// A manual publish ships the staged batch now, so a pending schedule for it is cancelled in the same lock.
export const runPublish = (options: PublishOptions = {}) => withCheckoutLock(async () => {
	const result = await publishLocked(undefined, options);
	if (result.commit) cancelAllPending();
	return result;
});

// pins: publish only if the staged batch is exactly these revisions; anything else throws PinnedBatchError before writing.
export const publishLocked = async (pins?: PinnedRevision[], options: PublishOptions = {}) => {
	const branchError = mainBranchError(await getCurrentBranch());
	if (branchError) throw new Error(branchError);

	if (pins && getPendingPublishPush()) {
		throw new PinnedBatchError('An earlier publish push is pending; retry it from the Publish view, then reschedule');
	}
	if (pins && getPublicationReconciliation()) {
		throw new PinnedBatchError('Publish recovery needs your review first; finish it in the Publish view, then reschedule');
	}

	if (getPendingPublishPush()) {
		const approvals = getStagedRevisions();
		const editedAfterStaging = listStoredPosts()
			.filter((post) => approvals.has(post.path) && approvals.get(post.path) !== post.hash)
			.map((post) => post.path);
		const alreadyPushed = await reconcilePublishedPush();
		const push = alreadyPushed
			? { ok: true, status: 0, output: 'The pending publish is already on origin/main; no commits were pushed.' }
			: await pushPublishedCommit();
		return {
			ok: push.ok,
			stagedCount: 0,
			liveCount: Object.keys(getPublishedPosts()).length,
			lastPublishedAt: getLastPublishedAt(),
			runAt: new Date().toISOString(),
			editedAfterStaging,
			push,
			results: []
		};
	}

	await initializeContentLocked();
	await syncSiteTextLocked();
	const posts = await listPostsLocked();
	const published = getPublishedPosts();
	const approvals = getStagedRevisions();
	const staged = new Set(posts.filter((post) => approvals.get(post.path) === post.contentHash).map((post) => post.path));
	const editedAfterStaging = posts
		.filter((post) => approvals.has(post.path) && approvals.get(post.path) !== post.contentHash)
		.map((post) => post.path);
	const going = posts.filter((post) => isPending(statusOf(post)) && staged.has(post.path));
	const goingRevisions = going.map((post) => ({ path: post.path, hash: post.contentHash }));
	const mismatch = pins ? pinMismatch(pins, goingRevisions, editedAfterStaging) : null;
	if (mismatch) throw new PinnedBatchError(`The staged batch changed since scheduling (${mismatch}); nothing was published`);
	if (going.length === 0) {
		if (editedAfterStaging.length) throw new PublishConflictError(editedAfterStaging);
		throw new Error('Nothing staged for publish');
	}

	const liveSet = buildLiveSet(posts, published, staged);
	const imageManifest = await prepareImageManifest(liveSet, options.imageTarget === undefined ? defaultImageTarget() : options.imageTarget);
	const paths = [svxGitDirectory, iconGitDirectory, ...going.map((post) => getPostGitPath(post.path))];
	const snapshot = await snapshotPublishTree(paths);
	let committed = false;
	try {
		await renderSvxDirectory(liveSet);
		await writeImageManifest(imageManifest);
		const exports = await renderBoundary(going);
		const build = await runCommand('build', BLOG_BUILD_COMMAND ?? 'pnpm build', contentBaseDirectory);
		const runAt = new Date().toISOString();
		if (!build.ok) {
			return {
				ok: false,
				stagedCount: going.length,
				liveCount: liveSet.length,
				lastPublishedAt: null,
				runAt,
				editedAfterStaging,
				push: { ok: false, status: null, output: 'skipped: build failed' },
				results: [build]
			};
		}

		let reconciled: string | null = null;
		const commit = await commitPaths(paths, 'cms: publish', async (commitPaths) => {
			reconciled = await assertRecoveredPathsPreserved(commitPaths);
		});
		if (!commit.ok) throw new Error(`Publish commit failed: ${commit.output}`);
		committed = true;
		for (const exported of exports) setExportedState(exported.path, exported.hash, exported.mtimeMs);
		const head = await getHeadCommit();
		if (!head) throw new Error('Cannot record the published commit: Git HEAD is unavailable');
		const deployment = await recordPublishedState(liveSet, head);
		clearStaged(going);
		setPendingPublishPush(head);
		finishPublicationReconciliation(reconciled);

		const push = await pushPublishedCommit();

		return {
			ok: push.ok,
			stagedCount: going.length,
			liveCount: liveSet.length,
			lastPublishedAt: deployment.lastPublishedAt,
			commit: head,
			runAt,
			editedAfterStaging,
			push,
			results: [build]
		};
	} finally {
		if (!committed) await snapshot.restore();
		await snapshot.discard();
	}
};

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import sharp from 'sharp';
import type { ImageTarget } from './publish-images.ts';

const root = mkdtempSync(join(tmpdir(), 'cms-publish-images-'));
after(() => rm(root, { recursive: true, force: true }));
const blog = join(root, 'blog');
const remote = join(root, 'remote.git');
const git = (...args: string[]) => execFileSync('git', ['-C', blog, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', blog]);
execFileSync('git', ['init', '-q', '--bare', remote]);
git('config', 'user.name', 'CMS Test');
git('config', 'user.email', 'cms-test@example.test');
git('config', 'commit.gpgsign', 'false');
git('remote', 'add', 'origin', remote);
mkdirSync(join(blog, 'content'));
mkdirSync(join(blog, 'src/posts'), { recursive: true });
writeFileSync(join(blog, 'src/posts/live.svx'),
	'---\ntitle: Live\ndate: 2026-01-01\npublished: true\n---\n\nLive body.\n');
git('add', '.');
git('commit', '-qm', 'initial live post');
git('push', '-qu', 'origin', 'main');
process.env.BLOG_CONTENT_BASE_DIR = blog;
process.env.BLOG_CMS_DB = join(root, 'cms.db');
process.env.BLOG_BUILD_COMMAND = 'test ! -e build.fail && touch build.started';

const { createPost, listPosts } = await import('./content.ts');
const { getStagedPaths, setStaged } = await import('./db.ts');
const { storeImage } = await import('./image-store.ts');
const { runPublish } = await import('./publish.ts');
const { getImageMeta } = await import('./image-store.ts');
const { createMemoryObjectStore } = await import('./object-store.ts');
const { manifestEntry, outputKey, planOutputs, RECIPE_VERSION } = await import('./image-recipe.ts');
const { MAX_DERIVED_IMAGES } = await import('./publish-images.ts');

const imageDatabase = join(root, 'images.db');
const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#336699' } }).png().toBuffer();

const baseUrl = 'https://img.example.test';
const memory = createMemoryObjectStore();
const putLog: string[] = [];
const target = (failOnPut = 0): ImageTarget => {
	let calls = 0;
	return {
		baseUrl,
		store: {
			list: (prefix) => memory.list(prefix),
			putIfAbsent: async (key, bytes, type) => {
				calls += 1;
				if (calls === failOnPut) throw new Error('put exploded');
				putLog.push(key);
				return memory.putIfAbsent(key, bytes, type);
			},
			delete: (key) => memory.delete(key)
		}
	};
};

const solid = (red: number, width = 600, height = 400, alpha = false) =>
	sharp({
		create: { width, height, channels: alpha ? 4 : 3, background: { r: red, g: 40, b: 90, alpha: alpha ? 0.5 : 1 } }
	}).png().toBuffer();

const newImage = async (red: number, width?: number, height?: number, alpha?: boolean) =>
	storeImage(await solid(red, width, height, alpha), 'png');

const expectedKeys = (name: string) => {
	const meta = getImageMeta(name);
	assert.ok(meta);
	return planOutputs(meta).map((output) => outputKey(RECIPE_VERSION, name.split('.')[0], output.width, output.format));
};

const stagedPost = async (title: string, body: string) => {
	const post = await createPost(`title: ${title}\ndate: 2026-01-01\npublish: true`, body, 'cms');
	setStaged(post.path, true);
	return post;
};

const snapshotCheckout = () => ({
	head: git('rev-parse', 'HEAD'),
	index: readFileSync(join(blog, '.git/index')),
	status: git('status', '--porcelain', '--', 'src', 'content')
});

const failsBeforeBuild = async (message: string | RegExp, postPath: string, options: { imageTarget: ImageTarget | null }) => {
	rmSync(join(blog, 'build.started'), { force: true });
	const before = snapshotCheckout();
	await assert.rejects(runPublish(options), { message });
	assert.deepEqual(snapshotCheckout(), before);
	assert.equal(existsSync(join(blog, 'build.started')), false);
	assert.ok(getStagedPaths().has(postPath));
};

const manifestAt = (ref: string) => JSON.parse(git('show', `${ref}:src/posts/images.json`));

test('a raw HTML img is refused and names the post', async () => {
	await listPosts();
	const name = await newImage(10);
	const post = await stagedPost('Raw html', `<img src="/img/${name}" alt="x">`);
	await failsBeforeBuild(
		`Raw HTML <img> for /img/${name} in ${post.path}; use Markdown image syntax`, post.path, { imageTarget: target() }
	);
	assert.equal(putLog.length, 0);
	setStaged(post.path, false);
});

test('a missing image is refused before any object store traffic', async () => {
	const name = '0123456789abcdef.png';
	const post = await stagedPost('Missing image', `![Alt text](/img/${name})`);
	await failsBeforeBuild(`Missing image /img/${name} referenced by ${post.path}`, post.path, { imageTarget: target() });
	assert.equal(putLog.length, 0);
	setStaged(post.path, false);
});

test('referenced images with no configured store are refused; a missing base URL too', async () => {
	const name = await newImage(20);
	const post = await stagedPost('Unconfigured', `![Alt](/img/${name})`);
	await failsBeforeBuild('image store is not configured', post.path, { imageTarget: null });
	await failsBeforeBuild('BLOG_IMAGE_BASE_URL is not set', post.path, { imageTarget: { ...target(), baseUrl: '' } });
	setStaged(post.path, false);
});

test(`more than ${MAX_DERIVED_IMAGES} images to derive is refused with nothing uploaded`, async () => {
	const names: string[] = [];
	for (let red = 0; red <= MAX_DERIVED_IMAGES; red += 1) names.push(await newImage(100 + red, 8, 8));
	const post = await stagedPost('Too many', names.map((name) => `![](/img/${name})`).join('\n\n'));
	await failsBeforeBuild(
		`${names.length} images need derived outputs; publish at most ${MAX_DERIVED_IMAGES} new images at a time`,
		post.path,
		{ imageTarget: target() }
	);
	assert.equal(putLog.length, 0);
	setStaged(post.path, false);
});

test('publish uploads only missing outputs and writes a manifest of referenced images only', async () => {
	const opaque = await newImage(30);
	const alpha = await newImage(31, 300, 200, true);
	await newImage(32);
	const post = await stagedPost('Two images', `![One](/img/${opaque})\n\n![Two](/img/${alpha})`);
	const result = await runPublish({ imageTarget: target() });
	assert.equal(result.ok, true);
	assert.ok(result.commit);

	const wanted = [...expectedKeys(opaque), ...expectedKeys(alpha)];
	assert.deepEqual([...putLog].sort(), wanted.sort());
	assert.ok(wanted.some((key) => key.endsWith('.png')));
	assert.ok(wanted.some((key) => key.endsWith('.jpg')));
	for (const key of wanted) assert.equal(memory.objects.has(key), true);

	const manifest = manifestAt(result.commit);
	const entry = (name: string) => {
		const meta = getImageMeta(name);
		assert.ok(meta);
		return manifestEntry(name, baseUrl, planOutputs(meta), meta);
	};
	assert.deepEqual(manifest, { [opaque]: entry(opaque), [alpha]: entry(alpha) });
	assert.match(git('show', '--name-only', '--format=', result.commit), /^src\/posts\/images\.json$/m);
	assert.match(git('show', `${result.commit}:src/posts/two-images.svx`), new RegExp(`!\\[One\\]\\(/img/${opaque}\\)`));
	assert.equal(getStagedPaths().has(post.path), false);
});

test('a second publish with the same images performs zero puts and adds only new outputs', async () => {
	putLog.length = 0;
	const untouched = [...memory.objects.entries()].map(([key, object]) => [key, object.bytes] as const);
	const fresh = await newImage(40);
	await stagedPost('Third image', `![Three](/img/${fresh})`);
	const result = await runPublish({ imageTarget: target() });
	assert.equal(result.ok, true);
	assert.deepEqual([...putLog].sort(), expectedKeys(fresh).sort());
	for (const [key, bytes] of untouched) assert.deepEqual(memory.objects.get(key)?.bytes, bytes);

	putLog.length = 0;
	await stagedPost('No new image', 'Plain words.');
	assert.equal((await runPublish({ imageTarget: target() })).ok, true);
	assert.equal(putLog.length, 0);
	assert.equal(Object.keys(manifestAt('HEAD')).length, 3);
});

test('a failed upload leaves the checkout untouched, and the retry reuses what was uploaded', async () => {
	putLog.length = 0;
	const first = await newImage(50);
	const second = await newImage(51);
	const post = await stagedPost('Flaky', `![](/img/${first})\n\n![](/img/${second})`);
	await failsBeforeBuild('put exploded', post.path, { imageTarget: target(3) });
	assert.equal(putLog.length, 2);
	assert.equal(existsSync(join(blog, 'src/posts/flaky.svx')), false);

	putLog.length = 0;
	const result = await runPublish({ imageTarget: target() });
	assert.equal(result.ok, true);
	const wanted = [...expectedKeys(first), ...expectedKeys(second)];
	assert.equal(putLog.length, wanted.length - 2);
	for (const key of wanted) assert.equal(memory.objects.has(key), true);
});

test('a build failure after upload keeps the objects and restores the snapshot', async () => {
	putLog.length = 0;
	const name = await newImage(60);
	const post = await stagedPost('Doomed build', `![](/img/${name})`);
	const before = snapshotCheckout();
	const manifestBefore = readFileSync(join(blog, 'src/posts/images.json'), 'utf8');
	writeFileSync(join(blog, 'build.fail'), '');
	const result = await runPublish({ imageTarget: target() });
	assert.equal(result.ok, false);
	assert.equal(result.commit, undefined);
	assert.deepEqual(snapshotCheckout(), before);
	assert.equal(readFileSync(join(blog, 'src/posts/images.json'), 'utf8'), manifestBefore);
	assert.equal(existsSync(join(blog, 'src/posts/doomed-build.svx')), false);
	assert.deepEqual([...putLog].sort(), expectedKeys(name).sort());
	assert.ok(getStagedPaths().has(post.path));

	rmSync(join(blog, 'build.fail'));
	putLog.length = 0;
	const retry = await runPublish({ imageTarget: target() });
	assert.equal(retry.ok, true);
	assert.equal(putLog.length, 0);
	assert.ok(retry.commit && name in manifestAt(retry.commit));
});

test('a live post whose image is gone blocks the next publish, not only staged posts', async () => {
	const connection = new DatabaseSync(imageDatabase);
	connection.exec('DELETE FROM images');
	connection.close();
	const next = await stagedPost('Next', 'No images here.');
	await failsBeforeBuild(/^Missing image \/img\/[0-9a-f]{16}\.(png|avif) referenced by .+\.md$/, next.path, {
		imageTarget: target()
	});
});

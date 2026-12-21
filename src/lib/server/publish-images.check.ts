import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import sharp from 'sharp';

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
process.env.BLOG_BUILD_COMMAND = 'touch build.started';

const { createPost, listPosts } = await import('./content.ts');
const { getStagedPaths, setStaged } = await import('./db.ts');
const { storeImage } = await import('./image-store.ts');
const { runPublish } = await import('./publish.ts');

const imageDatabase = join(root, 'images.db');
const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#336699' } }).png().toBuffer();

const failsBeforeBuild = async (message: string, postPath: string) => {
	rmSync(join(blog, 'build.started'), { force: true });
	const head = git('rev-parse', 'HEAD');
	const indexPath = join(blog, '.git/index');
	const index = readFileSync(indexPath);
	await assert.rejects(runPublish(), { message });
	assert.equal(git('rev-parse', 'HEAD'), head);
	assert.deepEqual(readFileSync(indexPath), index);
	assert.equal(existsSync(join(blog, 'build.started')), false);
	assert.ok(getStagedPaths().has(postPath));
};

test('missing images block publish until stored, and publish never writes static/img', async () => {
	await listPosts();
	const name = '0123456789abcdef.png';
	const stored = await storeImage(png, 'png');
	assert.notEqual(name, stored);
	const post = await createPost('title: Image post\ndate: 2026-01-01\npublish: true',
		`![Alt text](/img/${name})`, 'cms');
	setStaged(post.path, true);
	const head = git('rev-parse', 'HEAD');

	await failsBeforeBuild(`Missing image /img/${name} referenced by ${post.path}`, post.path);

	const present = await createPost('title: Present image\ndate: 2026-01-02\npublish: true',
		`<img src="/img/${stored}" alt="x">`, 'cms');
	setStaged(present.path, true);
	setStaged(post.path, false);
	const result = await runPublish();
	assert.equal(result.ok, true);
	assert.equal(existsSync(join(blog, 'build.started')), true);
	assert.notEqual(result.commit, head);
	assert.ok(result.commit);
	git('merge-base', '--is-ancestor', result.commit, 'origin/main');
	assert.equal(existsSync(join(blog, 'static/img')), false);
	assert.equal(git('ls-tree', '-r', '--name-only', result.commit, 'static'), '');
	assert.match(git('show', 'origin/main:src/posts/present-image.svx'), /<img src="\/img\//);
	assert.equal(getStagedPaths().has(present.path), false);
});

test('a live post whose image is gone blocks the next publish, not only staged posts', async () => {
	const connection = new DatabaseSync(imageDatabase);
	connection.exec('DELETE FROM images');
	connection.close();
	const next = await createPost('title: Next\ndate: 2026-01-03\npublish: true', 'No images here.', 'cms');
	setStaged(next.path, true);
	const live = git('show', 'origin/main:src/posts/present-image.svx').match(/\/img\/([0-9a-f]{16}\.png)/);
	assert.ok(live);
	const livePost = (await listPosts()).find((entry) => entry.title === 'Present image');
	assert.ok(livePost);
	await failsBeforeBuild(`Missing image /img/${live[1]} referenced by ${livePost.path}`, next.path);
});

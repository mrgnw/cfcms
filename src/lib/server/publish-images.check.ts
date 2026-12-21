import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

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
const { runPublish } = await import('./publish.ts');

test('missing staged images block publish before build, index writes and commit', async () => {
	await listPosts();
	const name = '0123456789abcdef.png';
	const post = await createPost('title: Image post\ndate: 2026-01-01\npublish: true',
		`![Alt text](/img/${name})`, 'cms');
	setStaged(post.path, true);
	const head = git('rev-parse', 'HEAD');
	const indexPath = join(blog, '.git/index');
	const index = readFileSync(indexPath);
	const buildMarker = join(blog, 'build.started');
	const imageDirectory = join(blog, 'static/img');
	const image = join(imageDirectory, name);
	const outside = join(root, name);
	const bytes = Buffer.from('89504e470d0a1a0a', 'hex');

	const failsBeforeBuild = async () => {
		await assert.rejects(runPublish(), {
			message: `Missing image /img/${name} referenced by ${post.path}`
		});
		assert.equal(git('rev-parse', 'HEAD'), head);
		assert.deepEqual(readFileSync(indexPath), index);
		assert.equal(existsSync(buildMarker), false);
		assert.ok(getStagedPaths().has(post.path));
	};

	await failsBeforeBuild();
	mkdirSync(imageDirectory, { recursive: true });
	writeFileSync(outside, bytes);
	symlinkSync(outside, image);
	await failsBeforeBuild();
	unlinkSync(image);
	writeFileSync(image, bytes);

	const result = await runPublish();
	assert.equal(result.ok, true);
	assert.equal(existsSync(buildMarker), true);
	assert.notEqual(result.commit, head);
	assert.ok(result.commit);
	git('merge-base', '--is-ancestor', result.commit, 'origin/main');
	assert.deepEqual(execFileSync('git', ['-C', blog, 'show', `${result.commit}:static/img/${name}`]), bytes);
	assert.deepEqual(execFileSync('git', ['-C', blog, 'show', `origin/main:static/img/${name}`]), bytes);
	assert.match(git('show', 'origin/main:src/posts/image-post.svx'), /!\[Alt text\]\(\/img\//);
	assert.equal(getStagedPaths().has(post.path), false);
});

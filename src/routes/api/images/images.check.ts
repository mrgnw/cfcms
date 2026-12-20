import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'cms-images-'));
after(() => rm(root, { recursive: true, force: true }));
execFileSync('git', ['init', '-q', '-b', 'main', root]);
process.env.BLOG_CONTENT_BASE_DIR = root;

const { detectImageExtension, imageContentTypes, imageExtension } = await import('#lib/server/images.js');
const { imageDirectory } = await import('#lib/server/paths.js');
const { POST } = await import('./+server.ts');
const { GET } = await import('../../img/[name]/+server.ts');

const jpeg = Buffer.from('ffd8ffe00000', 'hex');
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const garbage = Buffer.from('plain text');
const maxFileBytes = 10 * 1024 * 1024;
const imageName = '0123456789abcdef.png';
const fixtures = [
	['jpg', jpeg],
	['png', png],
	['gif', Buffer.from('GIF87a')],
	['gif', Buffer.from('GIF89a')],
	['webp', Buffer.from('RIFF\x08\0\0\0WEBPVP8 ')],
	['webp', Buffer.from('RIFF\x08\0\0\0WEBPVP8L')],
	['webp', Buffer.from('RIFF\x08\0\0\0WEBPVP8X')],
	['avif', Buffer.from('\0\0\0\x10ftypavif\0\0\0\0')],
	['avif', Buffer.from('\0\0\0\x14ftypmif1\0\0\0\0avis')]
] as const;

const post = (request: Request) => POST({ request } as never);
const upload = (body: FormData) => post(new Request('http://cms.test/api/images', { method: 'POST', body }));
const get = (name: string) => GET({ params: { name } } as never);
const imageForm = (data: Buffer<ArrayBuffer>) => {
	const form = new FormData();
	form.set('file', new File([data], 'untrusted.svg', { type: 'image/svg+xml' }));
	return form;
};

test('detects allowed image types from magic bytes', () => {
	for (const [extension, data] of fixtures) assert.equal(detectImageExtension(data), extension);
	for (const data of [svg, garbage, Buffer.alloc(0), jpeg.subarray(0, 2), png.subarray(0, 7),
		Buffer.from('\0\0\0\x10ftypheic\0\0\0\0'), Buffer.from('\0\0\0\x08ftypavif'),
		Buffer.from('RIFF\x08\0\0\0WAVEVP8 ')]) {
		assert.equal(detectImageExtension(data), null);
	}
});

test('rejects invalid files and multipart forms without writing', async () => {
	for (const data of [svg, garbage]) {
		const response = await upload(imageForm(data));
		assert.equal(response.status, 415);
		assert.deepEqual(await response.json(), { error: 'Unsupported image type' });
	}
	const duplicate = imageForm(png);
	duplicate.append('file', new File([png], 'other.png'));
	const unexpectedField = imageForm(png);
	unexpectedField.append('extra', 'value');
	const textField = new FormData();
	textField.set('file', 'not a file');
	for (const form of [duplicate, unexpectedField, textField, new FormData()]) {
		assert.equal((await upload(form)).status, 400);
	}
	const invalidMultipart = new Request('http://cms.test/api/images', {
		method: 'POST',
		headers: { 'Content-Type': 'multipart/form-data; boundary=expected' },
		body: 'malformed'
	});
	assert.equal((await post(invalidMultipart)).status, 400);
	assert.equal(existsSync(imageDirectory), false);
});

test('enforces file and request limits, including streams with no content length', async () => {
	assert.equal((await upload(imageForm(Buffer.alloc(maxFileBytes + 1)))).status, 413);

	const headers = { 'Content-Type': 'multipart/form-data; boundary=image' };
	const declared = new Request('http://cms.test/api/images', {
		method: 'POST', headers: { ...headers, 'Content-Length': String(12 * 1024 * 1024) }, body: ''
	});
	assert.equal((await post(declared)).status, 413);
	assert.equal(declared.bodyUsed, false);

	let cancelled = false;
	let chunks = 0;
	const chunk = new Uint8Array(512 * 1024);
	const body = new ReadableStream({
		pull(controller) {
			chunks += 1;
			if (chunks === 30) controller.close();
			else controller.enqueue(chunk);
		},
		cancel() { cancelled = true; }
	});
	const streamed = new Request('http://cms.test/api/images', {
		method: 'POST', headers, body, duplex: 'half'
	} as RequestInit);
	const response = await post(streamed);
	assert.equal(response.status, 413);
	assert.deepEqual(await response.json(), { error: 'Image exceeds the 10 MB limit' });
	assert.equal(cancelled, false);
	assert.ok(chunks < 30);
	assert.equal(existsSync(imageDirectory), false);
});

test('stores each image by its hash, serves its bytes, and never rewrites a duplicate', async () => {
	const exactLimit = Buffer.alloc(maxFileBytes);
	png.copy(exactLimit);
	for (const [extension, data] of [...fixtures, ['png', exactLimit] as const]) {
		const name = createHash('sha256').update(data).digest('hex').slice(0, 16) + '.' + extension;
		const first = await upload(imageForm(data));
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { url: '/img/' + name, name, bytes: data.length });
		const before = statSync(join(imageDirectory, name));
		assert.equal((await upload(imageForm(data))).status, 200);
		assert.equal(statSync(join(imageDirectory, name)).ino, before.ino);

		const preview = await get(name);
		assert.equal(preview.headers.get('Content-Type'), imageContentTypes[extension]);
		assert.deepEqual(Buffer.from(await preview.arrayBuffer()), data);
	}
	assert.equal(readdirSync(imageDirectory).length, fixtures.length + 1);
});

test('allows only exact image names and refuses traversal and symlinks', async () => {
	assert.equal(imageExtension(imageName), 'png');
	for (const name of ['../' + imageName, '..\\' + imageName, '%2e%2e%2f' + imageName,
		imageName + '\n', imageName + '/extra', imageName.toUpperCase(), '0123456789abcdef.svg',
		'0123456789abcde.png', '0123456789abcdef0.png']) {
		assert.equal(imageExtension(name), null);
		assert.equal((await get(name)).status, 404);
	}
	assert.equal((await get(imageName)).status, 404);
	const outside = join(root, imageName);
	writeFileSync(outside, 'outside the image directory');
	symlinkSync(outside, join(imageDirectory, imageName));
	assert.equal((await get(imageName)).status, 404);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'cms-images-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.BLOG_CONTENT_BASE_DIR = join(root, 'blog');
process.env.BLOG_CMS_DB = join(root, 'cms.db');
const imageDatabase = join(root, 'images.db');

const { detectImageExtension, imageContentTypes, imageExtension } = await import('#lib/server/images.js');
const { maxMasterBytes } = await import('#lib/server/image-store.js');
const { POST } = await import('./+server.ts');
const { GET } = await import('../../img/[name]/+server.ts');

const solid = (width: number, height: number, channels: 3 | 4 = 3) =>
	sharp({ create: { width, height, channels, background: { r: 200, g: 30, b: 30, alpha: 1 } } });
const jpeg = await solid(30, 10).jpeg().toBuffer();
const rotated = await solid(30, 10).jpeg().withMetadata({ orientation: 6 }).toBuffer();
const png = await solid(16, 16, 4).png().toBuffer();
const frames = await Promise.all([solid(8, 8).png().toBuffer(), sharp({
	create: { width: 8, height: 8, channels: 3, background: { r: 0, g: 0, b: 200 } }
}).png().toBuffer()]);
const animated = await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
const fixtures = [
	['jpg', jpeg],
	['jpg', rotated],
	['png', png],
	['gif', animated],
	['webp', await solid(20, 20).webp().toBuffer()],
	['avif', await solid(20, 20).avif().toBuffer()]
] as const;
const heic = Buffer.from('\0\0\0\x10ftypheic\0\0\0\0');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const garbage = Buffer.from('plain text');
const brokenJpeg = Buffer.from('ffd8ffe00000', 'hex');
const maxFileBytes = 10 * 1024 * 1024;
const imageName = '0123456789abcdef.png';

const post = (request: Request) => POST({ request } as never);
const upload = (body: FormData) => post(new Request('http://cms.test/api/images', { method: 'POST', body }));
const get = (name: string) => GET({ params: { name } } as never);
const imageForm = (data: Buffer) => {
	const form = new FormData();
	form.set('file', new File([new Uint8Array(data)], 'untrusted.svg', { type: 'image/svg+xml' }));
	return form;
};
const rows = (sql = 'SELECT name, width, height, frames, has_alpha, bytes, upload_bytes FROM images ORDER BY name') => {
	if (!existsSync(imageDatabase)) return [];
	const connection = new DatabaseSync(imageDatabase, { readOnly: true });
	try {
		return connection.prepare(sql).all() as Record<string, number | string>[];
	} finally {
		connection.close();
	}
};
const hash16 = (data: Buffer) => createHash('sha256').update(data).digest('hex').slice(0, 16);

test('detects allowed image types from magic bytes', () => {
	for (const [extension, data] of fixtures) assert.equal(detectImageExtension(data), extension);
	assert.equal(detectImageExtension(Buffer.from('GIF87a')), 'gif');
	assert.equal(detectImageExtension(Buffer.from('RIFF\x08\0\0\0WEBPVP8L')), 'webp');
	assert.equal(detectImageExtension(Buffer.from('\0\0\0\x14ftypmif1\0\0\0\0avis')), 'avif');
	assert.equal(detectImageExtension(heic), 'heic');
	for (const data of [svg, garbage, Buffer.alloc(0), jpeg.subarray(0, 2), png.subarray(0, 7),
		Buffer.from('\0\0\0\x08ftypavif'), Buffer.from('RIFF\x08\0\0\0WAVEVP8 ')]) {
		assert.equal(detectImageExtension(data), null);
	}
});

test('rejects invalid files and multipart forms without writing', async () => {
	for (const data of [svg, garbage]) {
		const response = await upload(imageForm(data));
		assert.equal(response.status, 415);
		assert.deepEqual(await response.json(), { error: 'Unsupported image type' });
	}
	const undecodable = await upload(imageForm(heic));
	assert.ok([415, 422].includes(undecodable.status));
	assert.match((await undecodable.json()).error, /HEIC/);

	const duplicate = imageForm(png);
	duplicate.append('file', new File([new Uint8Array(png)], 'other.png'));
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
	assert.deepEqual(rows(), []);
});

test('probe rejects files that carry image magic bytes but do not decode', async () => {
	const truncated = jpeg.subarray(0, 40);
	for (const [data, reason] of [[brokenJpeg, 'JPG'], [truncated, 'JPG'],
		[Buffer.concat([png.subarray(0, 8), Buffer.from('not a png')]), 'PNG']] as const) {
		const response = await upload(imageForm(data));
		assert.equal(response.status, 422);
		assert.deepEqual(await response.json(), { error: `Image is not a valid ${reason} file` });
	}
	assert.deepEqual(rows(), []);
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
	assert.deepEqual(rows(), []);
});

test('refuses more than 50 megapixels and writes nothing', async () => {
	const huge = await solid(8000, 8000).png().toBuffer();
	assert.ok(huge.length < maxFileBytes);
	const response = await upload(imageForm(huge));
	assert.equal(response.status, 413);
	assert.deepEqual(await response.json(), { error: 'Image exceeds 50 megapixels' });
	assert.deepEqual(rows(), []);
});

test('stores each image by its hash, serves its bytes, and returns the same name for a duplicate', async () => {
	const exactLimit = Buffer.concat([png, Buffer.alloc(maxFileBytes - png.length)]);
	for (const [extension, data] of [...fixtures, ['png', exactLimit] as const]) {
		const padded = data === exactLimit;
		const stored = padded ? 'avif' : extension;
		const name = hash16(data) + '.' + stored;
		const first = await upload(imageForm(data));
		assert.equal(first.status, 200);
		const { bytes, ...rest } = await first.json();
		assert.deepEqual(rest, { url: '/img/' + name, name });
		if (padded) assert.ok(bytes < data.length);
		else assert.equal(bytes, data.length);
		const second = await upload(imageForm(data));
		assert.deepEqual(await second.json(), { url: '/img/' + name, name, bytes });

		const preview = await get(name);
		assert.equal(preview.headers.get('Content-Type'), imageContentTypes[stored]);
		assert.equal(preview.headers.get('X-Content-Type-Options'), 'nosniff');
		assert.equal(preview.headers.get('Content-Length'), String(bytes));
		if (!padded) assert.deepEqual(Buffer.from(await preview.arrayBuffer()), data);
	}
	assert.equal(rows().length, fixtures.length + 1);
	assert.equal(existsSync(join(root, 'blog', 'static')), false);
});

test('records dimensions after EXIF orientation, frame count and alpha', () => {
	const byName = new Map(rows().map((row) => [row.name, row]));
	assert.deepEqual({ ...byName.get(hash16(jpeg) + '.jpg') },
		{ name: hash16(jpeg) + '.jpg', width: 30, height: 10, frames: 1, has_alpha: 0, bytes: jpeg.length, upload_bytes: jpeg.length });
	assert.equal(byName.get(hash16(rotated) + '.jpg')?.width, 10);
	assert.equal(byName.get(hash16(rotated) + '.jpg')?.height, 30);
	assert.equal(byName.get(hash16(animated) + '.gif')?.frames, 2);
	assert.equal(byName.get(hash16(png) + '.png')?.has_alpha, 1);
});

test('creates images.db with 16 KiB pages beside the main database, and a rollback journal', () => {
	const [{ page_size: pageSize }] = rows('PRAGMA page_size') as { page_size: number }[];
	assert.equal(pageSize, 16384);
	const [{ journal_mode: mode }] = rows('PRAGMA journal_mode') as { journal_mode: string }[];
	assert.equal(mode, 'delete');
});

test('refuses an upload that would pass 8 GiB of masters and writes nothing', async () => {
	const connection = new DatabaseSync(imageDatabase);
	const before = rows().length;
	connection.prepare('UPDATE images SET bytes = ? WHERE name = ?').run(maxMasterBytes - 1, hash16(jpeg) + '.jpg');
	connection.close();
	const extra = await solid(12, 12).png().toBuffer();
	const response = await upload(imageForm(extra));
	assert.equal(response.status, 507);
	assert.deepEqual(await response.json(), { error: 'Image store is full (8 GiB of masters)' });
	assert.equal(rows().length, before);
	const reset = new DatabaseSync(imageDatabase);
	reset.prepare('UPDATE images SET bytes = ? WHERE name = ?').run(jpeg.length, hash16(jpeg) + '.jpg');
	reset.close();
	assert.equal((await upload(imageForm(extra))).status, 200);
});

test('allows only exact image names and misses unknown ones', async () => {
	assert.equal(imageExtension(imageName), 'png');
	for (const name of ['../' + imageName, '..\\' + imageName, '%2e%2e%2f' + imageName,
		imageName + '\n', imageName + '/extra', imageName.toUpperCase(), '0123456789abcdef.svg',
		'0123456789abcdef.heic', '0123456789abcde.png', '0123456789abcdef0.png']) {
		assert.equal(imageExtension(name), null);
		assert.equal((await get(name)).status, 404);
	}
	assert.equal((await get(imageName)).status, 404);
});

test('rejects a hash prefix collision instead of returning another image', async () => {
	const data = await solid(13, 17).png().toBuffer();
	const prefix = hash16(data);
	const connection = new DatabaseSync(imageDatabase);
	connection.prepare(`INSERT INTO images
		(name, upload_sha256, upload_format, upload_bytes, format, bytes, width, height, frames, has_alpha, created_at, data)
		VALUES (?, ?, 'png', 1, 'png', 1, 1, 1, 1, 0, '2026-01-01', x'00')`)
		.run(`${prefix}.png`, `${prefix}${'0'.repeat(48)}`);
	const before = rows().length;
	try {
		const response = await upload(imageForm(data));
		assert.equal(response.status, 409);
		assert.equal(rows().length, before);
	} finally {
		connection.prepare('DELETE FROM images WHERE name = ?').run(`${prefix}.png`);
		connection.close();
	}
});

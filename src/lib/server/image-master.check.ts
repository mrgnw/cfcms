import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'cms-master-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.BLOG_CONTENT_BASE_DIR = join(root, 'blog');
process.env.BLOG_CMS_DB = join(root, 'cms.db');
const imageDatabase = join(root, 'images.db');

const { chooseMaster, createEncodeQueue } = await import('./image-master.ts');
const { ImageRejected } = await import('./images.ts');
const { getImage, storeImage } = await import('./image-store.ts');

const rows = () => {
	if (!existsSync(imageDatabase)) return [];
	const connection = new DatabaseSync(imageDatabase, { readOnly: true });
	try {
		return connection.prepare('SELECT * FROM images ORDER BY name').all() as Record<string, number | string>[];
	} finally {
		connection.close();
	}
};
const rowFor = (name: string) => rows().find((row) => row.name === name);
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex').slice(0, 16);
const heicTemporaryDirectories = () => readdirSync(tmpdir()).filter((entry) => entry.startsWith('cms-heic-')).length;

const screenshotSvg = (width: number, height: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect width="100%" height="100%" fill="#14161c"/>
	${Array.from({ length: 24 }, (_, line) =>
		`<text x="24" y="${40 + line * 28}" font-family="Menlo, monospace" font-size="16" fill="${line % 3 ? '#9ece6a' : '#7aa2f7'}">const value${line} = compute(${line}, "text-${line}");</text>`).join('')}
	<rect x="${width - 320}" y="40" width="280" height="160" rx="12" fill="#2a2f3d" stroke="#e0af68"/>
</svg>`;
const screenshotPng = (width = 1200, height = 720) => sharp(Buffer.from(screenshotSvg(width, height))).png().toBuffer();
const noise = (width = 300, height = 300) => sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });
const noisePng = () => noise().png().toBuffer();
const noiseJpeg = () => noise().jpeg({ quality: 40 }).toBuffer();
const blank = (width: number, height: number) =>
	sharp({ create: { width, height, channels: 3, background: { r: 30, g: 60, b: 90 } } });

test('a screenshot PNG is stored as AVIF when it is at most 75% of the upload', async () => {
	const upload = await screenshotPng();
	const name = await storeImage(upload, 'png');
	const row = rowFor(name);
	assert.equal(name, `${hash(upload)}.avif`);
	assert.equal(row?.format, 'avif');
	assert.equal(row?.upload_format, 'png');
	assert.equal(row?.upload_bytes, upload.length);
	assert.ok(Number(row?.bytes) * 4 <= upload.length * 3);
	const stored = getImage(name);
	assert.equal(stored?.contentType, 'image/avif');
	assert.equal(stored?.data.length, row?.bytes);
	const meta = await sharp(Buffer.from(stored!.data)).metadata();
	assert.deepEqual([meta.format, meta.width, meta.height, meta.depth], ['heif', 1200, 720, 'uchar']);
});

test('a noisy JPEG, which AVIF makes larger, stays as uploaded', async () => {
	const upload = await noiseJpeg();
	const name = await storeImage(upload, 'jpg');
	assert.equal(name, `${hash(upload)}.jpg`);
	assert.equal(rowFor(name)?.bytes, upload.length);
	assert.deepEqual(Buffer.from(getImage(name)!.data), upload);
});

test('animated GIF and WebP, and AVIF uploads, are kept as uploaded', async () => {
	const frames = [await screenshotPng(400, 300), await noise(400, 300).png().toBuffer()];
	const gif = await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
	const webp = await sharp(frames, { join: { animated: true } }).webp({ delay: [100, 100], loop: 0 }).toBuffer();
	const avif = await sharp(await screenshotPng()).avif({ quality: 90 }).toBuffer();
	for (const [data, extension] of [[gif, 'gif'], [webp, 'webp'], [avif, 'avif']] as const) {
		const name = await storeImage(data, extension);
		assert.equal(name, `${hash(data)}.${extension}`);
		assert.deepEqual(Buffer.from(getImage(name)!.data), data);
		assert.equal(rowFor(name)?.upload_bytes, rowFor(name)?.bytes);
	}
	assert.equal(rowFor(`${hash(gif)}.gif`)?.frames, 2);
});

test('an image over 24 megapixels, or with a gain map, is kept even if AVIF would be smaller', async () => {
	const upload = await screenshotPng();
	const probe = { width: 1200, height: 720, frames: 1, hasAlpha: false, gainMap: false };
	const encoded = await chooseMaster(upload, 'png', probe);
	assert.equal(encoded.format, 'avif');
	for (const kept of [{ ...probe, width: 6000, height: 4001 }, { ...probe, gainMap: true }]) {
		assert.deepEqual(await chooseMaster(upload, 'png', kept), { data: upload, format: 'png' });
	}

	const large = await blank(5000, 5000).png().toBuffer();
	const name = await storeImage(large, 'png');
	assert.equal(name, `${hash(large)}.png`);
	assert.deepEqual(Buffer.from(getImage(name)!.data), large);
	assert.equal(rowFor(name)?.width, 5000);
});

test('the same upload twice returns the same name and one row', async () => {
	const upload = await screenshotPng(900, 600);
	const first = await storeImage(upload, 'png');
	const before = rows().length;
	assert.equal(await storeImage(upload, 'png'), first);
	assert.equal(rows().length, before);
});

test('EXIF orientation is applied, dimensions follow it, only the ICC profile is kept', async () => {
	const upload = await sharp(Buffer.from(screenshotSvg(800, 400)))
		.withIccProfile('p3')
		.jpeg({ quality: 95 })
		.withMetadata({ orientation: 6 })
		.withExif({ IFD0: { Copyright: 'someone', Artist: 'someone' } })
		.toBuffer();
	assert.equal((await sharp(upload).metadata()).orientation, 6);
	const name = await storeImage(upload, 'jpg');
	const row = rowFor(name);
	assert.equal(row?.format, 'avif');
	assert.deepEqual([row?.width, row?.height], [400, 800]);
	const meta = await sharp(Buffer.from(getImage(name)!.data)).metadata();
	assert.deepEqual([meta.width, meta.height], [400, 800]);
	assert.equal(meta.exif, undefined);
	assert.ok(meta.icc);
	assert.equal(meta.orientation ?? 1, 1);
});

test('a kept upload keeps its EXIF', async () => {
	const upload = await noise(200, 200)
		.jpeg({ quality: 40 })
		.withExif({ IFD0: { Copyright: 'someone' } })
		.toBuffer();
	const name = await storeImage(upload, 'jpg');
	assert.equal(name.endsWith('.jpg'), true);
	assert.ok((await sharp(Buffer.from(getImage(name)!.data)).metadata()).exif);
});

const fakeSips = async (name: string, body: string) => {
	const path = join(root, name);
	await writeFile(path, `#!/bin/sh\n${body}\n`);
	await chmod(path, 0o755);
	return path;
};

test('HEIC goes through an injected sips and is always stored as AVIF', async () => {
	const decoded = join(root, 'decoded.png');
	await writeFile(decoded, await noisePng());
	const sipsPath = await fakeSips('fake-sips-ok', `case "$1" in
-g) printf '  pixelWidth: 300\\n  pixelHeight: 300\\n' ;;
-s) cp ${decoded} "$6" ;;
esac`);
	const upload = Buffer.concat([Buffer.from('\0\0\0\x14ftypheic\0\0\0\0mif1'), randomBytes(64)]);
	const directories = heicTemporaryDirectories();
	const name = await storeImage(upload, 'heic', { sipsPath });
	assert.equal(name, `${hash(upload)}.avif`);
	const row = rowFor(name);
	assert.deepEqual([row?.upload_format, row?.format, row?.upload_bytes, row?.width, row?.height],
		['heic', 'avif', upload.length, 300, 300]);
	assert.equal(await storeImage(upload, 'heic', { sipsPath: join(root, 'absent') }), name);
	assert.equal(heicTemporaryDirectories(), directories);
});

test('HEIC is rejected, with nothing written, when sips is missing, fails, or reports over 24 megapixels', async () => {
	const upload = Buffer.concat([Buffer.from('\0\0\0\x14ftypheic\0\0\0\0mif1'), randomBytes(48)]);
	const failing = await fakeSips('fake-sips-fail', 'exit 1');
	const huge = await fakeSips('fake-sips-huge', `case "$1" in
-g) printf '  pixelWidth: 6000\\n  pixelHeight: 4001\\n' ;;
*) exit 1 ;;
esac`);
	const before = rows().length;
	const directories = heicTemporaryDirectories();
	for (const [sipsPath, status, reason] of [
		[join(root, 'absent'), 415, /needs macOS sips/],
		[failing, 422, /not a valid HEIC/],
		[huge, 413, /exceeds 24 megapixels/]
	] as const) {
		await assert.rejects(storeImage(upload, 'heic', { sipsPath }), (caught) =>
			caught instanceof ImageRejected && caught.status === status && reason.test(caught.message));
	}
	assert.equal(rows().length, before);
	assert.equal(heicTemporaryDirectories(), directories);
});

test('a real HEIC decodes through the system sips', async (context) => {
	const source = join(root, 'real.png');
	const target = join(root, 'real.heic');
	await writeFile(source, await screenshotPng(800, 500));
	try {
		await promisify(execFile)('/usr/bin/sips', ['-s', 'format', 'heic', source, '--out', target], { timeout: 30_000 });
	} catch {
		context.skip('HEIC check skipped: /usr/bin/sips is missing or cannot encode HEIC on this machine');
		return;
	}
	const name = await storeImage(await readFile(target), 'heic');
	assert.equal(rowFor(name)?.format, 'avif');
	assert.deepEqual([rowFor(name)?.width, rowFor(name)?.height], [800, 500]);
});

const gate = () => {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	return { open, opened };
};

test('the encode queue holds one encode and three waiting, and fails a fifth upload fast with a 503', async () => {
	const enqueue = createEncodeQueue(3);
	const gates = Array.from({ length: 4 }, gate);
	const started: number[] = [];
	const tasks = gates.map((held, index) =>
		enqueue(async () => {
			started.push(index);
			await held.opened;
			return index;
		})
	);
	await assert.rejects(enqueue(async () => 99), (caught) =>
		caught instanceof ImageRejected &&
		caught.status === 503 &&
		caught.message === 'Too many images are being processed. Try again in a moment.');
	assert.deepEqual(started, [0]);
	for (const held of gates) held.open();
	assert.deepEqual(await Promise.all(tasks), [0, 1, 2, 3]);
	assert.deepEqual(started, [0, 1, 2, 3]);
	assert.equal(await enqueue(async () => 'again'), 'again');
});

test('the encode queue keeps running after a failed or timed-out encode and frees its slots', async () => {
	const enqueue = createEncodeQueue(3);
	const timedOut = new ImageRejected(503, 'Image encode took more than 60 seconds');
	const results = await Promise.allSettled([
		enqueue(async () => {
			throw new Error('encoder crashed');
		}),
		enqueue(async () => {
			throw timedOut;
		}),
		enqueue(async () => 'third'),
		enqueue(async () => 'fourth')
	]);
	assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected', 'fulfilled', 'fulfilled']);
	assert.equal((results[1] as PromiseRejectedResult).reason, timedOut);
	for (let round = 0; round < 3; round += 1) {
		assert.deepEqual(await Promise.all([1, 2, 3, 4].map((n) => enqueue(async () => n))), [1, 2, 3, 4]);
	}
});

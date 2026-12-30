import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { RECIPE_VERSION, manifestEntry, outputKey, planOutputs, renderOutput, type MasterInfo } from './image-recipe.ts';

const BASE_URL = 'https://img.example.com';
const NAME = '0123456789abcdef.jpg';
const HASH = '0123456789abcdef';

const solid = (width: number, height: number, channels: 3 | 4 = 3) =>
	sharp({ create: { width, height, channels, background: { r: 200, g: 80, b: 40, alpha: channels === 4 ? 0.5 : 1 } } });

const master = (overrides: Partial<MasterInfo> = {}): MasterInfo => ({
	width: 2000,
	height: 1500,
	frames: 1,
	hasAlpha: false,
	format: 'jpg',
	...overrides
});

test('plans two avif widths and a jpg fallback', () => {
	assert.deepEqual(planOutputs(master()), [
		{ width: 560, format: 'avif' },
		{ width: 1120, format: 'avif' },
		{ width: 1120, format: 'jpg' }
	]);
});

test('an alpha master gets a png fallback', () => {
	const plan = planOutputs(master({ hasAlpha: true, format: 'png' }));
	assert.deepEqual(plan.at(-1), { width: 1120, format: 'png' });
});

test('a narrow master yields one width per format', () => {
	assert.deepEqual(planOutputs(master({ width: 400, height: 300 })), [
		{ width: 400, format: 'avif' },
		{ width: 400, format: 'jpg' }
	]);
	assert.deepEqual(planOutputs(master({ width: 800, height: 600 })), [
		{ width: 560, format: 'avif' },
		{ width: 800, format: 'avif' },
		{ width: 800, format: 'jpg' }
	]);
});

test('an animated master yields only its original', async () => {
	const frames = [await solid(40, 30).png().toBuffer(), await sharp({ create: { width: 40, height: 30, channels: 3, background: '#00f' } }).png().toBuffer()];
	for (const format of ['gif', 'webp'] as const) {
		const bytes = await sharp(frames, { join: { animated: true } })[format]().toBuffer();
		const meta = await sharp(bytes, { animated: true }).metadata();
		assert((meta.pages ?? 1) > 1, `${format} fixture is animated`);
		const plan = planOutputs(master({ width: 40, height: 30, frames: meta.pages ?? 1, format }));
		assert.deepEqual(plan, [{ width: 'orig', format }]);
		const rendered = await renderOutput(bytes, plan[0]);
		assert.deepEqual(rendered.bytes, bytes);
		assert.equal(rendered.contentType, `image/${format}`);
		const entry = manifestEntry(NAME, BASE_URL, plan, { width: 40, height: 30 });
		assert.deepEqual(entry, {
			width: 40,
			height: 30,
			src: `${BASE_URL}/r1/${HASH}/orig.${format}`,
			sources: []
		});
	}
});

test('output keys follow the recipe layout', () => {
	assert.equal(outputKey(RECIPE_VERSION, HASH, 560, 'avif'), `r1/${HASH}/560.avif`);
	assert.equal(outputKey(2, HASH, 'orig', 'gif'), `r2/${HASH}/orig.gif`);
	assert.throws(() => outputKey(1, 'abc', 560, 'avif'));
	assert.throws(() => outputKey(1, HASH, 560, 'tiff'));
});

test('manifest entry matches the ADR example', () => {
	const entry = manifestEntry(NAME, BASE_URL, planOutputs(master({ width: 2240, height: 1680 })), {
		width: 2240,
		height: 1680
	});
	assert.deepEqual(entry, {
		width: 1120,
		height: 840,
		src: 'https://img.example.com/r1/0123456789abcdef/1120.jpg',
		sources: [
			{
				type: 'image/avif',
				srcset:
					'https://img.example.com/r1/0123456789abcdef/560.avif 560w, https://img.example.com/r1/0123456789abcdef/1120.avif 1120w'
			}
		]
	});
});

test('manifest dimensions equal the rendered fallback', async () => {
	const bytes = await solid(2001, 1333).jpeg().toBuffer();
	const info = master({ width: 2001, height: 1333 });
	const plan = planOutputs(info);
	const fallback = plan.at(-1)!;
	const rendered = await sharp((await renderOutput(bytes, fallback)).bytes).metadata();
	const entry = manifestEntry(NAME, BASE_URL, plan, info);
	assert.equal(entry.width, rendered.width);
	assert.equal(entry.height, rendered.height);
});

test('manifest dimensions match rendered fallbacks across aspect ratios', async () => {
	for (const [width, height] of [[3000, 1], [2240, 3], [1121, 3], [1, 7], [100, 500], [2001, 1333], [3000, 4000]]) {
		const bytes = await solid(width, height).png().toBuffer();
		const info = master({ width, height });
		const plan = planOutputs(info);
		const rendered = await sharp((await renderOutput(bytes, plan.at(-1)!)).bytes).metadata();
		const entry = manifestEntry(NAME, BASE_URL, plan, info);
		assert.equal(entry.width, rendered.width);
		assert.equal(entry.height, rendered.height);
	}
});

test('EXIF orientation is applied and no metadata is written', async () => {
	const bytes = await solid(1600, 800)
		.withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'secret', ImageDescription: 'secret' } } })
		.jpeg()
		.toBuffer();
	assert((await sharp(bytes).metadata()).exif, 'fixture carries EXIF');
	const probe = await sharp(bytes).metadata();
	assert.equal(probe.orientation, 6);
	const info = master({ width: 800, height: 1600 });
	for (const output of planOutputs(info)) {
		const { bytes: out, contentType } = await renderOutput(bytes, output);
		const meta = await sharp(out).metadata();
		assert.equal(meta.width, output.width);
		assert.equal(meta.height, Math.round((1600 * (output.width as number)) / 800));
		assert.equal(meta.exif, undefined, `${output.format} has no EXIF`);
		assert.equal(meta.icc, undefined);
		assert.equal(meta.space, 'srgb');
		assert.equal(contentType, { avif: 'image/avif', jpg: 'image/jpeg', png: 'image/png' }[output.format]);
	}
});

test('an alpha master renders a png fallback with alpha', async () => {
	const bytes = await solid(600, 300, 4).png().toBuffer();
	const plan = planOutputs(master({ width: 600, height: 300, hasAlpha: true, format: 'png' }));
	const fallback = plan.at(-1)!;
	assert.equal(fallback.format, 'png');
	const meta = await sharp((await renderOutput(bytes, fallback)).bytes).metadata();
	assert.equal(meta.format, 'png');
	assert.equal(meta.hasAlpha, true);
});

test('16-bit input is rendered as 8-bit', async () => {
	const bytes = await solid(100, 100).toColourspace('rgb16').png().toBuffer();
	assert.equal((await sharp(bytes).metadata()).depth, 'ushort');
	const meta = await sharp((await renderOutput(bytes, { width: 100, format: 'png' })).bytes).metadata();
	assert.equal(meta.depth, 'uchar');
});

test('an image over 50 megapixels is refused', async () => {
	const bytes = await solid(8000, 6251).png({ compressionLevel: 9 }).toBuffer();
	await assert.rejects(renderOutput(bytes, { width: 560, format: 'avif' }), /pixel limit/);
});

test('an image of exactly 50 megapixels is accepted', async () => {
	const bytes = await solid(8000, 6250).png({ compressionLevel: 9 }).toBuffer();
	const { bytes: out } = await renderOutput(bytes, { width: 560, format: 'jpg' });
	assert.equal((await sharp(out).metadata()).width, 560);
});

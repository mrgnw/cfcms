// Driven by analysis/avif_master_bench.py. Usage: node avif_master_bench.mjs SHARP_DIR OUT_DIR MODE FILE...
// MODE is "full" (lossless, lossy grid, derived variants) or "lossy" (lossy grid only).
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [sharpDir, outDir, mode, ...files] = process.argv.slice(2);
const sharp = createRequire(join(sharpDir, 'node_modules/'))('sharp');
const qualities = [50, 65, 80, 90];
const chromas = ['4:4:4', '4:2:0'];
const derivedSources = ['q65-444', 'q80-444', 'q90-444', 'q80-420'];
const timed = async (work) => {
	const start = performance.now();
	const data = await work();
	return { data, ms: Math.round(performance.now() - start) };
};
const pixels = (input) => sharp(input).ensureAlpha().toColourspace('srgb').raw().toBuffer();

const rows = [];
for (const file of files) {
	const input = readFileSync(file);
	const meta = await sharp(input).metadata();
	const stem = basename(file).replace(/\.[^.]+$/, '');
	const dir = join(outDir, stem);
	mkdirSync(dir, { recursive: true });
	const row = {
		file: basename(file), stem, bytes: input.length, width: meta.width, height: meta.height,
		hasAlpha: meta.hasAlpha, icc: Boolean(meta.icc), lossy: {}, derived: {}
	};

	const masters = {};
	for (const quality of qualities) {
		for (const chroma of chromas) {
			const key = `q${quality}-${chroma.replaceAll(':', '').slice(0, 3)}`;
			const { data, ms } = await timed(() => sharp(input).autoOrient().avif({ quality, effort: 4, chromaSubsampling: chroma }).toBuffer());
			writeFileSync(join(dir, `${key}.avif`), data);
			masters[key] = data;
			row.lossy[key] = { bytes: data.length, ms };
		}
	}

	if (mode === 'full') {
		const lossless = await timed(() => sharp(input).autoOrient().avif({ lossless: true, effort: 4 }).toBuffer());
		const exact = meta.orientation > 1 ? null : (await pixels(input)).equals(await pixels(lossless.data));
		row.losslessAvif = { bytes: lossless.data.length, ms: lossless.ms, exact };
		const webp = await timed(() => sharp(input).autoOrient().webp({ lossless: true, effort: 4 }).toBuffer());
		row.losslessWebp = { bytes: webp.data.length, ms: webp.ms };

		const width = Math.min(1120, meta.width);
		row.derivedWidth = width;
		row.downscaled = width < meta.width;
		const derive = (source) => sharp(source).autoOrient().resize({ width, withoutEnlargement: true });
		writeFileSync(join(dir, 'derived-reference.png'), await derive(input).png().toBuffer());
		for (const key of ['original', ...derivedSources]) {
			const data = await derive(key === 'original' ? input : masters[key]).avif({ quality: 60, effort: 4 }).toBuffer();
			writeFileSync(join(dir, `derived-from-${key}.avif`), data);
			row.derived[key] = { bytes: data.length };
		}
	}
	rows.push(row);
}
console.log(JSON.stringify({ versions: sharp.versions, rows }));

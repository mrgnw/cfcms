// Driven by analysis/image_pipeline_bench.py. Usage: node image_pipeline_bench.mjs MODE SCRATCH_DIR [args]
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';

const [mode, scratch, ...args] = process.argv.slice(2);
const require = createRequire(join(scratch, 'node_modules/'));
const ms = (start) => Math.round((performance.now() - start) * 10) / 10;
const open = (sharp, input, options = {}) => sharp(input, { failOn: 'error', limitInputPixels: 50_000_000, ...options });

const outputs = [
	{ key: 'avif560', width: 560, encode: (image, q) => image.avif({ quality: q, effort: 4 }) },
	{ key: 'avif1120', width: 1120, encode: (image, q) => image.avif({ quality: q, effort: 4 }) },
	{ key: 'jpeg1120', width: 1120, encode: (image) => image.jpeg({ quality: 80, mozjpeg: true }) }
];

const derive = (sharp, input, output, quality) =>
	output.encode(open(sharp, input).autoOrient().resize({ width: output.width, withoutEnlargement: true }), quality).toBuffer();

if (mode === 'recipe') {
	const sharp = require('sharp');
	const quality = Number(args[0]);
	const rows = [];
	for (const file of args.slice(1)) {
		const input = readFileSync(file);
		let start = performance.now();
		const meta = await open(sharp, input).metadata();
		const probeMs = ms(start);
		start = performance.now();
		await open(sharp, input).autoOrient().resize({ width: 64 }).raw().toBuffer();
		const decodeCheckMs = ms(start);
		const row = {
			file: basename(file), bytes: input.length, format: meta.format, width: meta.width, height: meta.height,
			pages: meta.pages ?? 1, hasAlpha: meta.hasAlpha, space: meta.space, depth: meta.depth, icc: Boolean(meta.icc),
			orientation: meta.orientation ?? null, probeMs, decodeCheckMs
		};
		const all = performance.now();
		for (const output of outputs) {
			start = performance.now();
			const data = await derive(sharp, input, output, quality);
			row[output.key] = { bytes: data.length, ms: ms(start) };
		}
		row.totalMs = ms(all);
		rows.push(row);
	}
	console.log(JSON.stringify({ versions: sharp.versions, avifOut: sharp.format.heif?.output, jxlOut: sharp.format.jxl?.output, rows }));
}

if (mode === 'mem') {
	const sharp = require('sharp');
	const input = args[0] === 'synthetic48mp'
		? await sharp({ create: { width: 8064, height: 6048, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
			.jpeg({ quality: 90 }).toBuffer()
		: readFileSync(args[0]);
	const task = args[1];
	const start = performance.now();
	if (task === 'recipe') for (const output of outputs) await derive(sharp, input, output, 50);
	if (task === 'master') await open(sharp, input).autoOrient().avif({ quality: 90, effort: 4 }).toBuffer();
	if (task === 'lossless') await open(sharp, input).autoOrient().avif({ lossless: true, effort: 4 }).toBuffer();
	console.log(JSON.stringify({ input: args[0], inputBytes: input.length, task, ms: ms(start), maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024) }));
}

if (mode === 'generation') {
	const sharp = require('sharp');
	const outDir = args[0];
	const rows = [];
	for (const file of args.slice(1)) {
		const input = readFileSync(file);
		const name = basename(file).replace(/\W+/g, '_');
		const reference = await open(sharp, input).autoOrient().resize({ width: 1120, withoutEnlargement: true }).png().toBuffer();
		writeFileSync(join(outDir, `${name}.ref.png`), reference);
		const row = { file: basename(file), originalBytes: input.length, masters: {}, derived: {} };
		const masters = { original: input };
		for (const [key, options] of [['avif_q80', { quality: 80 }], ['avif_q90', { quality: 90 }], ['avif_lossless', { lossless: true }]]) {
			const start = performance.now();
			masters[key] = await open(sharp, input).autoOrient().avif({ effort: 4, ...options }).toBuffer();
			row.masters[key] = { bytes: masters[key].length, ms: ms(start) };
		}
		for (const [masterKey, master] of Object.entries(masters)) {
			for (const quality of [50, 60]) {
				const data = await derive(sharp, master, outputs[1], quality);
				const key = `${masterKey}__avif1120_q${quality}`;
				row.derived[key] = { bytes: data.length };
				writeFileSync(join(outDir, `${name}.${key}.png`), await sharp(data).png().toBuffer());
			}
		}
		const jpeg = await derive(sharp, input, outputs[2], 50);
		row.derived.original__jpeg1120_q80 = { bytes: jpeg.length };
		writeFileSync(join(outDir, `${name}.original__jpeg1120_q80.png`), await sharp(jpeg).png().toBuffer());
		rows.push(row);
	}
	console.log(JSON.stringify(rows));
}

if (mode === 'animated') {
	const sharp = require('sharp');
	const rows = [];
	for (const file of args) {
		const input = readFileSync(file);
		const meta = await open(sharp, input, { animated: true }).metadata();
		const row = { file: basename(file), bytes: input.length, pages: meta.pages, width: meta.width, pageHeight: meta.pageHeight };
		for (const [key, encode] of [['avif', (image) => image.avif()], ['webp', (image) => image.webp({ quality: 75 })]]) {
			try {
				const start = performance.now();
				const data = await encode(open(sharp, input, { animated: true })).toBuffer();
				const out = await sharp(data, { animated: true }).metadata();
				row[key] = { bytes: data.length, pagesOut: out.pages ?? 1, ms: ms(start) };
			} catch (error) {
				row[key] = { error: String(error.message).slice(0, 120) };
			}
		}
		rows.push(row);
	}
	console.log(JSON.stringify(rows));
}

if (mode === 'sqlite') {
	const { DatabaseSync } = await import('node:sqlite');
	const dir = join(scratch, 'sqlite');
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const size = (path) => (existsSync(path) ? statSync(path).size : 0);
	const mb = (bytes) => Math.round(bytes / 1024 / 1024 * 10) / 10;
	const blobCount = 600;
	const blob = (index) => randomBytes(index % 20 === 0 ? 4_000_000 : 300_000);
	const results = [];

	for (const pageSize of [4096, 16384, 65536]) {
		for (const journal of ['WAL', 'DELETE']) {
			const path = join(dir, `images-${pageSize}-${journal}.db`);
			const db = new DatabaseSync(path);
			db.exec(`PRAGMA page_size = ${pageSize}; PRAGMA journal_mode = ${journal};
				CREATE TABLE images (name TEXT PRIMARY KEY, width INTEGER NOT NULL, bytes INTEGER NOT NULL, data BLOB NOT NULL) STRICT;`);
			const insert = db.prepare('INSERT INTO images (name, width, bytes, data) VALUES (?, ?, ?, ?)');
			let start = performance.now();
			let walPeak = 0;
			for (let index = 0; index < blobCount; index += 1) {
				const data = blob(index);
				insert.run(`img${index}`, 1120, data.length, data);
				walPeak = Math.max(walPeak, size(`${path}-wal`));
			}
			const insertMs = ms(start);
			start = performance.now();
			db.prepare('INSERT INTO images (name, width, bytes, data) VALUES (?, ?, ?, ?)').run('big', 1, 10_000_000, randomBytes(10_000_000));
			const insert10MbMs = ms(start);
			const walAfter10Mb = size(`${path}-wal`);
			start = performance.now();
			const metaRows = db.prepare('SELECT name, width, bytes FROM images').all().length;
			const metaScanMs = ms(start);
			start = performance.now();
			const big = db.prepare('SELECT data FROM images WHERE name = ?').get('big').data.length;
			const read10MbMs = ms(start);
			start = performance.now();
			let total = 0;
			for (const row of db.prepare('SELECT data FROM images').iterate()) total += row.data.length;
			const readAllMs = ms(start);
			results.push({
				pageSize, journal, insertMs, insert10MbMs, walPeakMb: mb(walPeak), walAfter10MbMb: mb(walAfter10Mb),
				dbMb: mb(size(path)), payloadMb: mb(total), metaRows, metaScanMs, read10MbMs, big, readAllMs
			});
			db.close();
		}
	}

	// Blobs in the main database: what the existing VACUUM INTO backup would commit to git.
	const mainPath = join(dir, 'main.db');
	const main = new DatabaseSync(mainPath);
	main.exec('PRAGMA journal_mode = WAL; CREATE TABLE posts (path TEXT PRIMARY KEY, body TEXT); CREATE TABLE images (name TEXT PRIMARY KEY, data BLOB NOT NULL);');
	const add = main.prepare('INSERT INTO images VALUES (?, ?)');
	for (let index = 0; index < blobCount; index += 1) add.run(`img${index}`, blob(index));
	let start = performance.now();
	main.exec(`VACUUM INTO '${join(dir, 'backup.db')}'`);
	const vacuumIntoMs = ms(start);
	main.exec("DELETE FROM images WHERE CAST(substr(name, 4) AS INTEGER) % 2 = 0");
	const afterDelete = { dbMb: mb(size(mainPath)), freelist: main.prepare('PRAGMA freelist_count').get().freelist_count };
	start = performance.now();
	main.exec('VACUUM');
	const vacuumMs = ms(start);
	console.log(JSON.stringify({
		results,
		mainDb: { vacuumIntoMs, backupMb: mb(size(join(dir, 'backup.db'))), afterDelete, vacuumMs, afterVacuumMb: mb(size(mainPath)) }
	}));
	main.close();
	rmSync(dir, { recursive: true, force: true });
}

if (mode === 'encode-samples') {
	const sharp = require('sharp');
	const [file, outDir] = args;
	const paths = [join(outDir, 'photo.q90.avif'), join(outDir, 'photo.1120.avif'), join(outDir, 'photo.1120.webp')];
	await sharp(file).avif({ quality: 90 }).toFile(paths[0]);
	await sharp(file).resize(1120).avif().toFile(paths[1]);
	await sharp(file).resize(1120).webp().toFile(paths[2]);
	console.log(JSON.stringify(paths));
}

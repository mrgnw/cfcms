import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import type { ImageRow } from './image-store.ts';
import type { GcSource, GcStores } from './image-gc.ts';
import type { ObjectStore } from './object-store.ts';

const root = mkdtempSync(join(tmpdir(), 'cms-image-gc-'));
after(() => rm(root, { recursive: true, force: true }));
const blog = join(root, 'blog');
mkdirSync(join(blog, 'content'), { recursive: true });
mkdirSync(join(blog, 'src/posts'), { recursive: true });
process.env.BLOG_CONTENT_BASE_DIR = blog;
process.env.BLOG_CMS_DB = join(root, 'cms.db');

const { appendRevision, upsertVersion, updatePublishedHash } = await import('./db.ts');
const {
	deleteUnreferencedImages, findUnreferencedImages, databaseSource, fileTexts, referencedNames, selectUnreferenced,
	MAX_DELETE, MAX_SCAN_FILE_BYTES
} = await import('./image-gc.ts');
const { listImageRows, storeImage } = await import('./image-store.ts');
const { outputKey, planOutputs, RECIPE_VERSION } = await import('./image-recipe.ts');
const { createMemoryObjectStore } = await import('./object-store.ts');

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-06-01T00:00:00.000Z');
const hex = (seed: number) => seed.toString(16).padStart(16, '0');
const nameOf = (seed: number) => `${hex(seed)}.avif`;
const row = (seed: number, ageMs: number): ImageRow => ({
	name: nameOf(seed),
	bytes: 1000 + seed,
	createdAt: new Date(now.getTime() - ageMs).toISOString()
});
const reference = (seed: number) => `![shot](/img/${nameOf(seed)})`;

test('an image is listed only when strictly older than 30 days', () => {
	const rows = [row(1, 30 * DAY), row(2, 30 * DAY + 1), row(3, 29 * DAY), row(4, 45 * DAY + 5 * 3600_000)];
	const listed = selectUnreferenced(rows, new Set(), now);
	assert.deepEqual(listed.map((image) => image.name), [nameOf(2), nameOf(4)]);
	assert.deepEqual(listed.map((image) => image.ageDays), [30, 45]);
	assert.equal(listed[1].bytes, 1004);
});

test('a referenced image is never listed, however old', () => {
	const rows = [row(1, 90 * DAY), row(2, 90 * DAY)];
	assert.deepEqual(selectUnreferenced(rows, new Set([nameOf(1)]), now).map((image) => image.name), [nameOf(2)]);
});

test('only the exact name token counts as a reference', async () => {
	const name = nameOf(0xabc);
	const texts = [
		`/img/${hex(0xabc)}0123.avif`,
		`/img/${hex(0xabc)}.avifx`,
		`/img/${hex(0xabc)}.avif_2`,
		`/img/${hex(0xabc).slice(1)}.avif`,
		`/img/x${hex(0xabc)}.avif`,
		`${name} without the folder`,
		`/img/${hex(0xabc)}.jpg`
	];
	const found = await referencedNames(texts);
	assert.ok(!found.has(name), [...found].join());
	for (const text of [
		`![a](/img/${name})`,
		`![a](/img/${name} "title")`,
		`<img src="/img/${name}">`,
		`see /img/${name}.`,
		`[a]: /img/${name}\n`,
		`/img/${name}?w=1`
	]) {
		assert.ok((await referencedNames([text])).has(name), text);
	}
});

test('searching more texts than the cap fails with a reason', async () => {
	await assert.rejects(referencedNames(['a', 'b', 'c'], 2), /More than 2 saved texts/);
	assert.ok((await referencedNames(['a', 'b'], 2)).size === 0);
});

test('a name kept by a revision, a version, a published revision or a file is not listed', async () => {
	const old = new Date(now.getTime() - 100 * DAY).toISOString();
	const images: ImageRow[] = [1, 2, 3, 4, 5, 6].map((seed) => ({ ...row(seed, 100 * DAY), createdAt: old }));
	appendRevision('a.md', 'title: A', `${reference(1)}`, 'h-a1', 'site');
	appendRevision('a.md', 'title: A', 'rewritten without images', 'h-a2', 'site');
	appendRevision('b.md', 'title: B', reference(3), 'h-b1', 'site');
	updatePublishedHash('b.md', 'h-b1');
	appendRevision('b.md', 'title: B', 'drafting something else', 'h-b2', 'site');
	appendRevision('c.md', 'title: C', 'plain', 'h-c1', 'site');
	upsertVersion({
		path: 'c.md', writer: 'llm', sessionId: 'sess', baseHash: 'h-c1', frontmatter: 'title: C', body: reference(2)
	});
	writeFileSync(join(blog, 'content/d.llm.md'), `---\ntitle: D\n---\n${reference(4)}\n`);
	writeFileSync(join(blog, 'src/posts/live.svx'), `---\ntitle: Live\n---\n${reference(5)}\n`);

	const source: GcSource = { ...databaseSource, images: () => images };
	const listed = await findUnreferencedImages(now, source);
	assert.deepEqual(listed.map((image) => image.name), [nameOf(6)]);
});

test('a reference in any text file, or a manifest key, keeps the image', async () => {
	writeFileSync(join(blog, 'content/notes.txt'), `scratch ${reference(11)}\n`);
	mkdirSync(join(blog, 'content/nested/deeper'), { recursive: true });
	writeFileSync(join(blog, 'content/nested/deeper/page.html'), `<img src="/img/${nameOf(12)}">`);
	writeFileSync(join(blog, 'src/posts/data.json'), JSON.stringify({ hero: `/img/${nameOf(13)}` }));
	writeFileSync(join(blog, 'src/posts/images.json'), JSON.stringify({ [nameOf(14)]: { width: 1 } }));
	const source: GcSource = {
		...databaseSource,
		images: () => [11, 12, 13, 14, 15].map((seed) => row(seed, 100 * DAY))
	};
	assert.deepEqual((await findUnreferencedImages(now, source)).map((image) => image.name), [nameOf(15)]);
});

test('a malformed manifest fails the scan with a reason', async () => {
	writeFileSync(join(blog, 'src/posts/images.json'), '{ broken');
	await assert.rejects(findUnreferencedImages(now, databaseSource), /images\.json is not valid JSON/);
	writeFileSync(join(blog, 'src/posts/images.json'), '{}\n');
});

test('files over the size limit and symlinks fail the scan', async () => {
	const scanned = join(root, 'scan');
	mkdirSync(scanned, { recursive: true });
	writeFileSync(join(scanned, 'small.txt'), 'small');
	writeFileSync(join(scanned, 'big.txt'), Buffer.alloc(MAX_SCAN_FILE_BYTES + 1, 97));
	writeFileSync(join(root, 'outside.txt'), reference(21));
	symlinkSync(join(root, 'outside.txt'), join(scanned, 'link.txt'));
	mkdirSync(join(root, 'outside-dir'), { recursive: true });
	writeFileSync(join(root, 'outside-dir/inner.txt'), reference(22));
	symlinkSync(join(root, 'outside-dir'), join(scanned, 'linked-dir'));

	const scan = () => Array.fromAsync(fileTexts(scanned, 10));
	await assert.rejects(scan, /symlink/);
	unlinkSync(join(scanned, 'link.txt'));
	unlinkSync(join(scanned, 'linked-dir'));
	await assert.rejects(scan, /cannot be safely searched/);
});

test('more files than the cap fails the scan with a reason', async () => {
	const crowded = join(root, 'crowded');
	mkdirSync(crowded, { recursive: true });
	for (const index of [1, 2, 3]) writeFileSync(join(crowded, `f${index}.txt`), 'x');
	await assert.rejects(async () => {
		for await (const text of fileTexts(crowded, 2)) assert.ok(text);
	}, /More than 2 files to search/);
	const texts: string[] = [];
	for await (const text of fileTexts(crowded, 3)) texts.push(text);
	assert.equal(texts.length, 3);
});

test('texts are read across page boundaries', async () => {
	for (let index = 0; index < 1100; index += 1) {
		appendRevision(`bulk-${index}.md`, 'title: B', index === 1099 ? reference(7) : 'text', `h-bulk-${index}`, 'site');
	}
	const source: GcSource = { ...databaseSource, images: () => [row(7, 100 * DAY), row(8, 100 * DAY)] };
	assert.deepEqual((await findUnreferencedImages(now, source)).map((image) => image.name), [nameOf(8)]);
});

type Log = string[];

const fakeSource = (rows: ImageRow[], log: Log) => {
	let texts: string[] = [];
	const source: GcSource = {
		images: () => rows.slice(),
		texts: () => (async function* () { yield* texts; })(),
		isReferenced: (name) => texts.some((text) => text.includes(`/img/${name}`)),
		deleteRow: (name) => {
			log.push(`row ${name}`);
			rows.splice(rows.findIndex((entry) => entry.name === name), 1);
		}
	};
	return { source, setTexts: (next: string[]) => { texts = next; } };
};

const loggingStore = (log: Log, label: string, failOn: string | null = null) => {
	const memory = createMemoryObjectStore();
	const store: ObjectStore = {
		list: (prefix) => memory.list(prefix),
		putIfAbsent: (key, bytes, type) => memory.putIfAbsent(key, bytes, type),
		delete: async (key) => {
			if (key === failOn) throw new Error(`${label} exploded`);
			log.push(`${label} ${key}`);
			await memory.delete(key);
		}
	};
	return { store, memory };
};

const seed = async (images: ObjectStore, masters: ObjectStore, ...seeds: number[]) => {
	for (const value of seeds) {
		for (const output of planOutputs({ width: 2000, height: 1000, frames: 1, hasAlpha: false, format: 'avif' })) {
			await images.putIfAbsent(outputKey(RECIPE_VERSION, hex(value), output.width, output.format), new Uint8Array([1]), 'x/y');
		}
		await masters.putIfAbsent(`masters/${nameOf(value)}`, new Uint8Array([2]), 'image/avif');
	}
};

test('delete removes derived objects, then the master copy, then the row; other images are untouched', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY), row(2, 90 * DAY)];
	const { source } = fakeSource(rows, log);
	const derived = loggingStore(log, 'derived');
	const masters = loggingStore(log, 'master');
	await seed(derived.store, masters.store, 1, 2);
	const stores: GcStores = { images: derived.store, masters: masters.store };

	const result = await deleteUnreferencedImages([nameOf(1)], stores, now, source);

	assert.deepEqual(result, { deleted: [nameOf(1)], kept: [], failed: [] });
	const kinds = log.map((entry) => entry.split(' ')[0]);
	assert.deepEqual(kinds, ['derived', 'derived', 'derived', 'master', 'row']);
	assert.ok(log[3].endsWith(`masters/${nameOf(1)}`));
	assert.deepEqual([...await derived.memory.list('r')].every((key) => key.includes(hex(2))), true);
	assert.equal(derived.memory.objects.size, 3);
	assert.deepEqual([...masters.memory.objects.keys()], [`masters/${nameOf(2)}`]);
	assert.deepEqual(rows.map((entry) => entry.name), [nameOf(2)]);
});

test('a failed delete in the image store leaves the row and the master copy, and the rest continue', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY), row(2, 90 * DAY)];
	const { source } = fakeSource(rows, log);
	const failing = outputKey(RECIPE_VERSION, hex(1), 1120, 'avif');
	const derived = loggingStore(log, 'derived', failing);
	const masters = loggingStore(log, 'master');
	await seed(derived.store, masters.store, 1, 2);

	const result = await deleteUnreferencedImages([nameOf(1), nameOf(2)], { images: derived.store, masters: masters.store }, now, source);

	assert.deepEqual(result.deleted, [nameOf(2)]);
	assert.equal(result.failed.length, 1);
	assert.equal(result.failed[0].name, nameOf(1));
	assert.match(result.failed[0].reason, /derived exploded/);
	assert.ok(rows.some((entry) => entry.name === nameOf(1)), 'row survives');
	assert.ok(masters.memory.objects.has(`masters/${nameOf(1)}`), 'master copy survives');
	assert.ok(!log.includes(`row ${nameOf(1)}`));
});

test('a failed master copy delete leaves the row', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY)];
	const { source } = fakeSource(rows, log);
	const derived = loggingStore(log, 'derived');
	const masters = loggingStore(log, 'master', `masters/${nameOf(1)}`);
	await seed(derived.store, masters.store, 1);

	const result = await deleteUnreferencedImages([nameOf(1)], { images: derived.store, masters: masters.store }, now, source);

	assert.deepEqual(result.deleted, []);
	assert.equal(result.failed[0].name, nameOf(1));
	assert.equal(rows.length, 1);
	assert.ok(!log.some((entry) => entry.startsWith('row')));
});

test('a reference added between the dry run and the confirm keeps the image', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY), row(2, 90 * DAY)];
	const { source, setTexts } = fakeSource(rows, log);
	const derived = loggingStore(log, 'derived');
	const masters = loggingStore(log, 'master');
	await seed(derived.store, masters.store, 1, 2);

	const listed = (await findUnreferencedImages(now, source)).map((image) => image.name);
	assert.deepEqual(listed, [nameOf(1), nameOf(2)]);
	setTexts([`later edit ${reference(1)}`]);

	const result = await deleteUnreferencedImages(listed, { images: derived.store, masters: masters.store }, now, source);

	assert.deepEqual(result, { deleted: [nameOf(2)], kept: [nameOf(1)], failed: [] });
	assert.ok(rows.some((entry) => entry.name === nameOf(1)));
	assert.equal(derived.memory.objects.size, 3);
	assert.ok(masters.memory.objects.has(`masters/${nameOf(1)}`));
});

test('a reference added between two individual deletes keeps that image and deletes the others', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY), row(2, 90 * DAY), row(3, 90 * DAY)];
	const { source, setTexts } = fakeSource(rows, log);
	const racing: GcSource = {
		...source,
		deleteRow: (name) => {
			source.deleteRow(name);
			if (name === nameOf(1)) setTexts([`added meanwhile ${reference(2)}`]);
		}
	};
	const derived = loggingStore(log, 'derived');
	const masters = loggingStore(log, 'master');
	await seed(derived.store, masters.store, 1, 2, 3);

	const listed = (await findUnreferencedImages(now, racing)).map((image) => image.name);
	assert.deepEqual(listed, [nameOf(1), nameOf(2), nameOf(3)]);
	const result = await deleteUnreferencedImages(listed, { images: derived.store, masters: masters.store }, now, racing);

	assert.deepEqual(result, { deleted: [nameOf(1), nameOf(3)], kept: [nameOf(2)], failed: [] });
	assert.deepEqual(rows.map((entry) => entry.name), [nameOf(2)]);
	assert.equal(derived.memory.objects.size, 3);
	assert.deepEqual([...masters.memory.objects.keys()], [`masters/${nameOf(2)}`]);
});

test('a reference that appears while the remote copies are deleted keeps the row', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY)];
	const { source, setTexts } = fakeSource(rows, log);
	const derived = loggingStore(log, 'derived');
	const masters = createMemoryObjectStore();
	const slowMasters: ObjectStore = {
		...masters,
		list: (prefix) => masters.list(prefix),
		putIfAbsent: (key, bytes, type) => masters.putIfAbsent(key, bytes, type),
		delete: async (key) => {
			setTexts([reference(1)]);
			await masters.delete(key);
		}
	};
	await seed(derived.store, slowMasters, 1);

	const result = await deleteUnreferencedImages([nameOf(1)], { images: derived.store, masters: slowMasters }, now, source);

	assert.deepEqual(result, { deleted: [], kept: [nameOf(1)], failed: [] });
	assert.equal(rows.length, 1);
});

test('the database source sees a reference saved after the scan, by exact name token only', async () => {
	const name = nameOf(0x51);
	assert.equal(databaseSource.isReferenced(name), false);
	appendRevision('late-a.md', 'title: L', `/img/${name}x and /img/${hex(0x51)}.jpg`, 'h-late-a', 'site');
	assert.equal(databaseSource.isReferenced(name), false);
	appendRevision('late-b.md', 'title: L', reference(0x51), 'h-late-b', 'site');
	assert.equal(databaseSource.isReferenced(name), true);
	upsertVersion({
		path: 'late-c.md', writer: 'llm', sessionId: 'sess', baseHash: 'h-late-c', frontmatter: 'title: C', body: reference(0x52)
	});
	assert.equal(databaseSource.isReferenced(nameOf(0x52)), true);
});

test('a name that was never listed, or is too new, is kept', async () => {
	const log: Log = [];
	const rows = [row(1, 10 * DAY)];
	const { source } = fakeSource(rows, log);
	const stores: GcStores = { images: createMemoryObjectStore(), masters: createMemoryObjectStore() };
	const result = await deleteUnreferencedImages([nameOf(1), nameOf(99)], stores, now, source);
	assert.deepEqual(result, { deleted: [], kept: [nameOf(1), nameOf(99)], failed: [] });
	assert.equal(rows.length, 1);
});

test('delete refuses, and touches nothing, when image storage is not set up', async () => {
	const log: Log = [];
	const rows = [row(1, 90 * DAY)];
	const { source } = fakeSource(rows, log);
	const stores: GcStores[] = [
		{ images: null, masters: null },
		{ images: createMemoryObjectStore(), masters: null },
		{ images: null, masters: createMemoryObjectStore() }
	];
	for (const unready of stores) {
		await assert.rejects(
			deleteUnreferencedImages([nameOf(1)], unready, now, source),
			/Image storage is not set up, so unused images can't be cleaned up yet\./
		);
	}
	assert.equal(rows.length, 1);
	assert.deepEqual(log, []);
});

test('delete refuses a list over the cap', async () => {
	const names = Array.from({ length: MAX_DELETE + 1 }, (_, index) => nameOf(index));
	await assert.rejects(deleteUnreferencedImages(names, { images: createMemoryObjectStore(), masters: createMemoryObjectStore() }, now), /Too many images/);
});

test('real store: an old unreferenced image is removed from images.db and both buckets', async () => {
	const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: '#336699' } }).png().toBuffer();
	const name = await storeImage(png, 'png');
	const later = new Date(Date.now() + 31 * DAY);
	assert.ok(listImageRows().some((entry) => entry.name === name));

	const listed = await findUnreferencedImages(later);
	assert.deepEqual(listed.map((image) => image.name), [name]);
	assert.equal(await findUnreferencedImages().then((images) => images.length), 0, 'a new image is not listed');

	const derived = createMemoryObjectStore();
	const masters = createMemoryObjectStore();
	await derived.putIfAbsent(`r1/${name.split('.')[0]}/560.avif`, new Uint8Array([1]), 'image/avif');
	await derived.putIfAbsent(`r1/${name.split('.')[0]}x/560.avif`, new Uint8Array([1]), 'image/avif');
	await masters.putIfAbsent(`masters/${name}`, new Uint8Array([1]), 'image/png');

	const result = await deleteUnreferencedImages([name], { images: derived, masters }, later);

	assert.deepEqual(result.deleted, [name]);
	assert.ok(!listImageRows().some((entry) => entry.name === name));
	assert.deepEqual([...derived.objects.keys()], [`r1/${name.split('.')[0]}x/560.avif`]);
	assert.equal(masters.objects.size, 0);
});

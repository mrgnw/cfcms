import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'cms-masters-backup-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.BLOG_CMS_DB = join(root, 'cms.db');
delete process.env.R2_MASTERS_BUCKET;

const { storeImage, getImage, listImageNames, restoreMaster } = await import('./image-store.ts');
const { getMetaValue } = await import('./db.ts');
const { createMemoryObjectStore } = await import('./object-store.ts');
const {
	MAX_MASTERS_PER_RUN, backupMasters, getMastersBackupStatus, maybeBackupMasters, restoreMasters, runMastersBackup
} = await import('./image-masters-backup.ts');

const solid = (red: number, width = 8) =>
	sharp({ create: { width, height: 8, channels: 3, background: { r: red, g: 10, b: 20 } } }).png().toBuffer();

const names = new Set<string>();
const addImages = async (count: number, from: number) => {
	for (let n = from; n < from + count; n++) {
		names.add(await storeImage(await solid(n % 256, 8 + Math.floor(n / 256)), 'png'));
	}
};

await addImages(3, 0);

test('copies only missing masters, with the stored content type', async () => {
	const store = createMemoryObjectStore();
	const [first] = [...names];
	await store.putIfAbsent(`masters/${first}`, getImage(first)!.data, 'image/png');
	assert.deepEqual(await backupMasters(store), { copied: 2, pending: 0, error: null });
	assert.equal(store.objects.size, 3);
	for (const name of names) assert.equal(store.objects.get(`masters/${name}`)?.contentType, 'image/png');
	assert.deepEqual(await backupMasters(store), { copied: 0, pending: 0, error: null });
});

test('copies at most 200 masters per run and drains the rest on the next', async () => {
	await addImages(MAX_MASTERS_PER_RUN + 4, 3);
	const store = createMemoryObjectStore();
	const total = names.size;
	assert.deepEqual(await backupMasters(store), {
		copied: MAX_MASTERS_PER_RUN, pending: total - MAX_MASTERS_PER_RUN, error: null
	});
	assert.equal(store.objects.size, MAX_MASTERS_PER_RUN);
	assert.deepEqual(await backupMasters(store), { copied: total - MAX_MASTERS_PER_RUN, pending: 0, error: null });
});

test('an object store error stops the run, is returned, and does not throw', async () => {
	const memory = createMemoryObjectStore();
	let puts = 0;
	const result = await backupMasters({
		list: (prefix) => memory.list(prefix),
		delete: (key) => memory.delete(key),
		putIfAbsent: async (key, bytes, type) => {
			if (++puts === 3) throw new Error('put exploded');
			return memory.putIfAbsent(key, bytes, type);
		}
	});
	assert.equal(result.copied, 2);
	assert.equal(result.error, 'put exploded');
	assert.equal(result.pending, names.size - 2);
	const listFails = await backupMasters({
		list: async () => {
			throw new Error('list exploded');
		},
		delete: memory.delete,
		putIfAbsent: memory.putIfAbsent
	});
	assert.deepEqual(listFails, { copied: 0, pending: names.size, error: 'list exploded' });
});

test('an unconfigured store records the state and the Publish line count', async () => {
	assert.deepEqual(await runMastersBackup(), { copied: 0, pending: names.size, error: 'not configured' });
	assert.deepEqual(getMastersBackupStatus(), { pending: names.size, failed: false });
	assert.equal(JSON.parse(getMetaValue('mastersBackup')!).configured, false);
	assert.equal(maybeBackupMasters(), undefined);
});

test('restore rebuilds a deleted row with the same name and bytes and skips existing rows', async () => {
	const store = createMemoryObjectStore();
	await backupMasters(store);
	await backupMasters(store);
	const [victim, keeper] = [...names];
	const before = Buffer.from(getImage(victim)!.data);
	const keeperBefore = Buffer.from(getImage(keeper)!.data);
	const database = new DatabaseSync(join(root, 'images.db'));
	database.prepare('DELETE FROM images WHERE name = ?').run(victim);
	database.close();
	assert.equal(getImage(victim), null);

	assert.deepEqual(await restoreMasters(store), { restored: 1, skipped: names.size - 1, conflicts: [], failed: [] });
	assert.ok(Buffer.from(getImage(victim)!.data).equals(before));
	assert.ok(Buffer.from(getImage(keeper)!.data).equals(keeperBefore));
	assert.equal(await storeImage(await solid(0), 'png'), victim);
	assert.deepEqual(await restoreMasters(store), { restored: 0, skipped: names.size, conflicts: [], failed: [] });
});

test('restore reports an undecodable object and keeps going', async () => {
	const store = createMemoryObjectStore();
	await store.putIfAbsent('masters/0000000000000000.png', new Uint8Array([1, 2, 3]), 'image/png');
	const report = await restoreMasters(store);
	assert.equal(report.restored, 0);
	assert.deepEqual(report.failed.map((entry) => entry.name), ['0000000000000000.png']);
});

test('restoreMaster reports restored, exists and conflict distinctly', async () => {
	const bytes = await solid(200, 33);
	const name = await storeImage(bytes, 'png');
	assert.equal(await restoreMaster(name, bytes), 'exists');

	const moved = `${'f'.repeat(16)}.png`;
	const database = new DatabaseSync(join(root, 'images.db'));
	database.prepare('UPDATE images SET name = ? WHERE name = ?').run(moved, name);
	database.close();

	assert.equal(await restoreMaster(name, bytes), 'conflict');
	assert.equal(getImage(name), null);
	assert.ok(getImage(moved));
});

test('restoreMasters lists a conflict and does not count it as restored', async () => {
	const store = createMemoryObjectStore();
	const bytes = await solid(201, 34);
	const name = await storeImage(bytes, 'png');
	const database = new DatabaseSync(join(root, 'images.db'));
	database.prepare('UPDATE images SET name = ? WHERE name = ?').run(`${'e'.repeat(16)}.png`, name);
	database.close();
	await store.putIfAbsent(`masters/${name}`, bytes, 'image/png');
	for (const existing of listImageNames()) if (existing !== `${'e'.repeat(16)}.png`) await store.delete(`masters/${existing}`);

	const report = await restoreMasters(store);

	assert.equal(report.restored, 0);
	assert.deepEqual(report.conflicts, [name]);
	assert.deepEqual(report.failed, []);
});

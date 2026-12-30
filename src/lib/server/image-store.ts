import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { chooseMaster, masterFromHeic, type Master, type MasterOptions } from './image-master';
import {
	ImageRejected, imageContentTypes, imageExtension, probeImage,
	type ImageExtension, type ImageProbe
} from './images';
import { imageDatabasePath } from './paths';

export const maxMasterBytes = 8 * 1024 ** 3;
const pageSize = 16384;

export type UploadFormat = ImageExtension | 'heic';

let instance: DatabaseSync | null = null;

const db = () => {
	if (instance) return instance;

	const fresh = !existsSync(imageDatabasePath);
	mkdirSync(dirname(imageDatabasePath), { recursive: true });
	const opened = new DatabaseSync(imageDatabasePath, { timeout: 5_000 });
	opened.exec(`
		PRAGMA page_size = ${pageSize};

		CREATE TABLE IF NOT EXISTS images (
			name TEXT PRIMARY KEY,
			upload_sha256 TEXT NOT NULL UNIQUE,
			upload_format TEXT NOT NULL,
			upload_bytes INTEGER NOT NULL,
			format TEXT NOT NULL,
			bytes INTEGER NOT NULL,
			width INTEGER NOT NULL,
			height INTEGER NOT NULL,
			frames INTEGER NOT NULL,
			has_alpha INTEGER NOT NULL,
			created_at TEXT NOT NULL,
			data BLOB NOT NULL
		) STRICT;
	`);
	if (fresh) {
		const row = opened.prepare('PRAGMA page_size').get() as { page_size: number };
		assert.equal(row.page_size, pageSize);
	}
	instance = opened;
	return opened;
};

type Row = Record<string, unknown>;

const findName = (sha256: string) => {
	const row = db().prepare('SELECT name FROM images WHERE upload_sha256 = ?')
		.get(sha256) as Row | undefined;
	return row ? String(row.name) : null;
};

const insertMaster = (
	sha256: string, upload: Buffer, uploadFormat: UploadFormat, master: Master, probe: ImageProbe
) => {
	assert.ok(master.data.length > 0);
	const conn = db();
	conn.exec('BEGIN IMMEDIATE');
	try {
		const existing = findName(sha256);
		if (existing) {
			conn.exec('COMMIT');
			return existing;
		}
		const collision = conn.prepare('SELECT 1 FROM images WHERE name LIKE ?')
			.get(`${sha256.slice(0, 16)}.%`);
		if (collision) throw new ImageRejected(409, 'Image name conflicts with an existing upload');
		const total = conn.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM images').get() as { total: number };
		if (total.total + master.data.length > maxMasterBytes) {
			throw new ImageRejected(507, 'Image store is full (8 GiB of masters)');
		}
		const name = `${sha256.slice(0, 16)}.${master.format}`;
		conn.prepare(`INSERT INTO images
			(name, upload_sha256, upload_format, upload_bytes, format, bytes, width, height, frames, has_alpha,
				created_at, data)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
			name, sha256, uploadFormat, upload.length, master.format, master.data.length,
			probe.width, probe.height, probe.frames, probe.hasAlpha ? 1 : 0, new Date().toISOString(), master.data
		);
		conn.exec('COMMIT');
		return name;
	} catch (caught) {
		conn.exec('ROLLBACK');
		throw caught;
	}
};

const buildMaster = async (upload: Buffer, extension: UploadFormat, options: MasterOptions) => {
	if (extension === 'heic') return masterFromHeic(upload, options);
	const probe = await probeImage(upload, extension);
	return { probe, master: await chooseMaster(upload, extension, probe) };
};

export const storeImage = async (upload: Buffer, extension: UploadFormat, options: MasterOptions = {}) => {
	const sha256 = createHash('sha256').update(upload).digest('hex');
	const existing = findName(sha256);
	if (existing) return existing;

	const { probe, master } = await buildMaster(upload, extension, options);
	insertMaster(sha256, upload, extension, master, probe);
	const name = findName(sha256);
	assert.ok(name && imageExtension(name), 'stored image has a valid name');
	return name;
};

export const getImage = (name: string) => {
	const extension = imageExtension(name);
	if (!extension) return null;
	const row = db().prepare('SELECT data FROM images WHERE name = ?').get(name) as Row | undefined;
	if (!row) return null;
	return { data: row.data as Uint8Array, contentType: imageContentTypes[extension] };
};

export const imageBytes = (name: string) => {
	const row = db().prepare('SELECT bytes FROM images WHERE name = ?').get(name) as Row | undefined;
	assert.ok(row, 'stored image has a row');
	return Number(row.bytes);
};

export const missingImages = (names: Iterable<string>) => {
	const statement = db().prepare('SELECT 1 AS present FROM images WHERE name = ?');
	return [...names].filter((name) => !statement.get(name));
};

export type ImageMeta = { width: number; height: number; frames: number; hasAlpha: boolean; format: string };

export const getImageMeta = (name: string): ImageMeta | null => {
	const row = db().prepare('SELECT width, height, frames, has_alpha, format FROM images WHERE name = ?')
		.get(name) as Row | undefined;
	if (!row) return null;
	return {
		width: Number(row.width),
		height: Number(row.height),
		frames: Number(row.frames),
		hasAlpha: Number(row.has_alpha) === 1,
		format: String(row.format)
	};
};

export const listImageNames = () =>
	(db().prepare('SELECT name FROM images ORDER BY created_at, name').all() as Row[]).map((row) => String(row.name));

export type RestoreOutcome = 'restored' | 'exists' | 'conflict';

export const restoreMaster = async (name: string, data: Buffer): Promise<RestoreOutcome> => {
	const extension = imageExtension(name);
	assert.ok(extension, 'restored name is a valid image name');
	if (db().prepare('SELECT 1 AS present FROM images WHERE name = ?').get(name)) return 'exists';
	const probe = await probeImage(data, extension);
	const digest = createHash('sha256').update(data).digest('hex');
	const uploadSha256 = name.slice(0, 16) + digest.slice(16);
	const inserted = db().prepare(`INSERT OR IGNORE INTO images
		(name, upload_sha256, upload_format, upload_bytes, format, bytes, width, height, frames, has_alpha,
			created_at, data)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		name, uploadSha256, extension, data.length, extension, data.length,
		probe.width, probe.height, probe.frames, probe.hasAlpha ? 1 : 0, new Date().toISOString(), data
	);
	return inserted.changes === 0 ? 'conflict' : 'restored';
};

export type ImageRow = { name: string; bytes: number; createdAt: string };

export const listImageRows = (): ImageRow[] =>
	(db().prepare('SELECT name, bytes, created_at FROM images ORDER BY created_at, name').all() as Row[]).map((row) => ({
		name: String(row.name),
		bytes: Number(row.bytes),
		createdAt: String(row.created_at)
	}));

export const deleteImageRow = (name: string) => {
	assert.ok(imageExtension(name), 'image name is valid');
	db().prepare('DELETE FROM images WHERE name = ?').run(name);
};

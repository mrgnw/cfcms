import assert from 'node:assert/strict';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pageStoredTexts, storedTextsContaining } from './db';
import { RECIPE_VERSION } from './image-recipe';
import { deleteImageRow, listImageRows, type ImageRow } from './image-store';
import { createR2ObjectStore, loadObjectStoreConfig, type ObjectStore } from './object-store';
import { contentDirectory, svxDirectory } from './paths';

export const MIN_AGE_DAYS = 30;
export const MAX_TEXTS = 200_000;
export const MAX_DELETE = 2_000;
const PAGE_SIZE = 500;
const MAX_CANDIDATE_TEXTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const NAME_TOKEN = /\/img\/([0-9a-f]{16}\.[a-z0-9]+)(?![A-Za-z0-9_-])/g;
export const MAX_SCAN_FILES = 50_000;
export const MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024;
const MANIFEST_NAME = 'images.json';

export class ImageGcError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ImageGcError';
	}
}

export const STORAGE_NOT_SET_UP = "Image storage is not set up, so unused images can't be cleaned up yet.";

export type UnusedImage = { name: string; bytes: number; createdAt: string; ageDays: number };

export type GcStores = { images: ObjectStore | null; masters: ObjectStore | null };

type ReadyStores = { images: ObjectStore; masters: ObjectStore };

export type GcSource = {
	images(): ImageRow[];
	texts(): AsyncIterable<string>;
	isReferenced(name: string): boolean;
	deleteRow(name: string): void;
};

export type GcResult = {
	deleted: string[];
	kept: string[];
	failed: { name: string; reason: string }[];
};

export const referencedNames = async (
	texts: AsyncIterable<string> | Iterable<string>,
	maxTexts = MAX_TEXTS
): Promise<Set<string>> => {
	const names = new Set<string>();
	let seen = 0;
	for await (const text of texts) {
		seen += 1;
		if (seen > maxTexts) {
			throw new ImageGcError(`More than ${maxTexts} saved texts to search, so no image can be proven unused`);
		}
		for (const match of text.matchAll(NAME_TOKEN)) names.add(match[1]);
	}
	return names;
};

export const selectUnreferenced = (images: ImageRow[], referenced: Set<string>, now: Date): UnusedImage[] =>
	images.flatMap((image) => {
		const created = Date.parse(image.createdAt);
		assert.ok(Number.isFinite(created), `image ${image.name} has a valid created_at`);
		const ageMs = now.getTime() - created;
		if (ageMs <= MIN_AGE_DAYS * DAY_MS || referenced.has(image.name)) return [];
		return [{ name: image.name, bytes: image.bytes, createdAt: image.createdAt, ageDays: Math.floor(ageMs / DAY_MS) }];
	});

async function* storedTexts(): AsyncGenerator<string> {
	for (const table of ['revisions', 'versions'] as const) {
		for (let after = 0; ; ) {
			const page = pageStoredTexts(table, after, PAGE_SIZE);
			if (page.texts.length === 0) break;
			yield* page.texts;
			after = page.last;
		}
	}
}

export async function* fileTexts(directory: string, maxFiles: number): AsyncGenerator<string> {
	let entries;
	try {
		entries = await readdir(directory, { recursive: true, withFileTypes: true });
	} catch (caught) {
		if ((caught as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw caught;
	}
	if (entries.some((entry) => entry.isSymbolicLink())) {
		throw new ImageGcError(`A symlink in ${directory} cannot be searched, so no image can be proven unused`);
	}
	const files = entries.filter((entry) => entry.isFile());
	if (files.length > maxFiles) {
		throw new ImageGcError(`More than ${maxFiles} files to search in ${directory}, so no image can be proven unused`);
	}
	for (const file of files) {
		const path = join(file.parentPath, file.name);
		try {
			const stat = await lstat(path);
			if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) {
				throw new ImageGcError(`${path} cannot be safely searched, so no image can be proven unused`);
			}
			yield await readFile(path, 'utf8');
		} catch (caught) {
			if ((caught as NodeJS.ErrnoException).code !== 'ENOENT') throw caught;
		}
	}
}

async function* manifestTexts(): AsyncGenerator<string> {
	let raw: string;
	try {
		raw = await readFile(join(svxDirectory, MANIFEST_NAME), 'utf8');
	} catch (caught) {
		if ((caught as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw caught;
	}
	let manifest: unknown;
	try {
		manifest = JSON.parse(raw);
	} catch {
		throw new ImageGcError(`${MANIFEST_NAME} is not valid JSON, so no image can be proven unused`);
	}
	if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
		throw new ImageGcError(`${MANIFEST_NAME} is not an object, so no image can be proven unused`);
	}
	for (const name of Object.keys(manifest)) yield `/img/${name}`;
}

async function* everyText(): AsyncGenerator<string> {
	yield* storedTexts();
	yield* fileTexts(contentDirectory, MAX_SCAN_FILES);
	yield* fileTexts(svxDirectory, MAX_SCAN_FILES);
	yield* manifestTexts();
}

const storedTextMentions = (name: string): boolean => {
	const candidates = storedTextsContaining(`/img/${name}`, MAX_CANDIDATE_TEXTS);
	if (candidates.length >= MAX_CANDIDATE_TEXTS) return true;
	return candidates.some((text) => [...text.matchAll(NAME_TOKEN)].some((match) => match[1] === name));
};

export const databaseSource: GcSource = {
	images: listImageRows,
	texts: everyText,
	isReferenced: storedTextMentions,
	deleteRow: deleteImageRow
};

export const defaultGcStores = (): GcStores => {
	const config = loadObjectStoreConfig();
	if (!config) return { images: null, masters: null };
	return {
		images: createR2ObjectStore(config, config.imageBucket),
		masters: createR2ObjectStore(config, config.mastersBucket)
	};
};

export const assertStoresConfigured: (stores: GcStores) => asserts stores is ReadyStores = (stores) => {
	if (!stores.images || !stores.masters) throw new ImageGcError(STORAGE_NOT_SET_UP);
};

export const findUnreferencedImages = async (
	now: Date = new Date(),
	source: GcSource = databaseSource
): Promise<UnusedImage[]> => selectUnreferenced(source.images(), await referencedNames(source.texts()), now);

const deleteDerived = async (store: ObjectStore, name: string) => {
	const hash16 = name.split('.')[0];
	assert.match(hash16, /^[0-9a-f]{16}$/);
	for (let recipe = 1; recipe <= RECIPE_VERSION; recipe += 1) {
		for (const key of await store.list(`r${recipe}/${hash16}/`)) await store.delete(key);
	}
};

const deleteOne = async (
	name: string,
	stores: ReadyStores,
	source: GcSource
): Promise<'deleted' | 'kept'> => {
	if (source.isReferenced(name)) return 'kept';
	await deleteDerived(stores.images, name);
	await stores.masters.delete(`masters/${name}`);
	if (source.isReferenced(name)) return 'kept';
	source.deleteRow(name);
	return 'deleted';
};

export const deleteUnreferencedImages = async (
	names: string[],
	stores: GcStores,
	now: Date = new Date(),
	source: GcSource = databaseSource
): Promise<GcResult> => {
	assertStoresConfigured(stores);
	if (names.length > MAX_DELETE) throw new ImageGcError(`Too many images in one clean-up (limit ${MAX_DELETE})`);
	const stillUnused = new Set((await findUnreferencedImages(now, source)).map((image) => image.name));
	const result: GcResult = { deleted: [], kept: [], failed: [] };
	for (const name of new Set(names)) {
		if (!stillUnused.has(name)) {
			result.kept.push(name);
			continue;
		}
		try {
			if ((await deleteOne(name, stores, source)) === 'deleted') result.deleted.push(name);
			else result.kept.push(name);
		} catch (caught) {
			result.failed.push({ name, reason: caught instanceof Error ? caught.message : String(caught) });
		}
	}
	return result;
};

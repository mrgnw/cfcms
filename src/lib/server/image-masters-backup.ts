import { getMetaValue, setMetaValue } from './db';
import { imageExtension } from './images';
import { getImage, listImageNames, restoreMaster } from './image-store';
import { createR2ObjectStore, loadObjectStoreConfig, type ObjectStore, type ReadableObjectStore } from './object-store';

export const MASTERS_PREFIX = 'masters/';
export const MAX_MASTERS_PER_RUN = 200;

const statusKey = 'mastersBackup';
const attemptKey = 'mastersBackupAttemptAt';
const dailyMs = 24 * 60 * 60 * 1000;
const retryDelayMs = 5 * 60 * 1000;

export type MastersBackupResult = { copied: number; pending: number; error: string | null };

type MastersBackupRecord = MastersBackupResult & { at: string; configured: boolean };

export const backupMasters = async (store: ObjectStore): Promise<MastersBackupResult> => {
	const names = listImageNames();
	let copied = 0;
	let done = 0;
	let missing = names;
	try {
		const listed = await store.list(MASTERS_PREFIX);
		missing = names.filter((name) => !listed.has(`${MASTERS_PREFIX}${name}`));
		for (const name of missing.slice(0, MAX_MASTERS_PER_RUN)) {
			const master = getImage(name);
			if (master) {
				const outcome = await store.putIfAbsent(`${MASTERS_PREFIX}${name}`, master.data, master.contentType);
				if (outcome === 'created') copied += 1;
			}
			done += 1;
		}
		return { copied, pending: missing.length - done, error: null };
	} catch (caught) {
		const reason = caught instanceof Error ? caught.message : String(caught);
		return { copied, pending: missing.length - done, error: reason.slice(0, 2000) };
	}
};

export type RestoreReport = {
	restored: number;
	skipped: number;
	conflicts: string[];
	failed: { name: string; reason: string }[];
};

export const restoreMasters = async (store: ReadableObjectStore): Promise<RestoreReport> => {
	const report: RestoreReport = { restored: 0, skipped: 0, conflicts: [], failed: [] };
	const existing = new Set(listImageNames());
	for (const key of [...await store.list(MASTERS_PREFIX)].sort()) {
		const name = key.slice(MASTERS_PREFIX.length);
		if (!imageExtension(name) || existing.has(name)) {
			report.skipped += 1;
			continue;
		}
		try {
			const bytes = await store.get(key);
			if (!bytes) throw new Error('object disappeared');
			const outcome = await restoreMaster(name, Buffer.from(bytes));
			if (outcome === 'restored') report.restored += 1;
			else if (outcome === 'exists') report.skipped += 1;
			else report.conflicts.push(name);
		} catch (caught) {
			report.failed.push({ name, reason: caught instanceof Error ? caught.message : String(caught) });
		}
	}
	return report;
};

const record = (result: MastersBackupResult, configured: boolean) => {
	const state: MastersBackupRecord = { ...result, configured, at: new Date().toISOString() };
	setMetaValue(statusKey, JSON.stringify(state));
};

const readRecord = (): MastersBackupRecord | null => {
	const raw = getMetaValue(statusKey);
	return raw ? (JSON.parse(raw) as MastersBackupRecord) : null;
};

export const getMastersBackupStatus = () => {
	const state = readRecord();
	return { pending: state?.pending ?? 0, failed: Boolean(state?.configured && state.error) };
};

export const runMastersBackup = async (): Promise<MastersBackupResult> => {
	setMetaValue(attemptKey, new Date().toISOString());
	const config = loadObjectStoreConfig();
	if (!config) {
		const result = { copied: 0, pending: listImageNames().length, error: 'not configured' };
		record(result, false);
		return result;
	}
	const result = await backupMasters(createR2ObjectStore(config, config.mastersBucket));
	record(result, true);
	if (result.error) console.error('image masters backup failed', result.error);
	return result;
};

const mastersBackupIsDue = () => {
	const now = Date.now();
	const attemptAge = now - Date.parse(getMetaValue(attemptKey) ?? '');
	if (!(attemptAge >= 0)) return true;
	const state = readRecord();
	return attemptAge >= (state?.configured && state.pending > 0 ? retryDelayMs : dailyMs);
};

let running: Promise<void> | null = null;

export const maybeBackupMasters = () => {
	try {
		if (running || !mastersBackupIsDue()) return;
	} catch (caught) {
		console.error('image masters backup failed', caught);
		return;
	}
	running = runMastersBackup()
		.then(() => undefined, (caught) => console.error('image masters backup failed', caught))
		.finally(() => {
			running = null;
		});
	return running;
};

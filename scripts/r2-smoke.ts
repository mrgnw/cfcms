import { randomUUID } from 'node:crypto';
import {
	createR2ObjectStore,
	IMMUTABLE_CACHE_CONTROL,
	loadObjectStoreConfig
} from '../src/lib/server/object-store.ts';

const required = [
	'R2_ACCOUNT_ID',
	'R2_ACCESS_KEY_ID',
	'R2_SECRET_ACCESS_KEY',
	'R2_IMAGE_BUCKET',
	'R2_MASTERS_BUCKET',
	'BLOG_IMAGE_BASE_URL'
] as const;
const missing = required.filter((name) => !process.env[name]?.trim());
if (missing.length) {
	console.error(`FAIL config missing: ${missing.join(', ')}`);
	process.exit(2);
}

const config = loadObjectStoreConfig(
	Object.fromEntries([...required, 'R2_MASTERS_JURISDICTION'].map((name) => [name, process.env[name]]))
);
if (!config) {
	console.error('FAIL config invalid');
	process.exit(2);
}

function pass(label: string): void {
	console.log(`PASS ${label}`);
}

function fail(label: string): never {
	throw new Error(label);
}

async function runBucket(bucket: string, checkPublic: boolean): Promise<void> {
	const store = createR2ObjectStore(config, bucket);
	const key = `smoke/${randomUUID()}.txt`;
	const bytes = new TextEncoder().encode('cfcms R2 smoke check');
	let putResult: 'created' | 'exists' | undefined;
	try {
		const before = await store.list('smoke/');
		if (before.has(key)) fail(`${bucket} initial list unexpectedly contains key`);
		pass(`${bucket} initial list`);
		putResult = await store.putIfAbsent(key, bytes, 'text/plain; charset=utf-8');
		if (putResult !== 'created') fail(`${bucket} first put returned ${putResult}`);
		pass(`${bucket} first put returned ${putResult}`);
		const duplicate = await store.putIfAbsent(key, bytes, 'text/plain; charset=utf-8');
		if (duplicate !== 'exists') fail(`${bucket} duplicate put returned ${duplicate}`);
		pass(`${bucket} duplicate put returned ${duplicate} (HTTP 412 expected by store)`);
		const stored = await store.get(key);
		if (!stored || stored.length !== bytes.length || stored.some((byte, i) => byte !== bytes[i])) {
			fail(`${bucket} get bytes mismatch`);
		}
		pass(`${bucket} get bytes match`);
		if (checkPublic) {
			const response = await fetch(`${config.imageBaseUrl}/${key}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
			if (response.status !== 200) fail(`image public fetch returned HTTP ${response.status}`);
			if (response.headers.get('content-type') !== 'text/plain; charset=utf-8') {
				fail(`image public fetch content-type was ${response.headers.get('content-type')}`);
			}
			if (response.headers.get('cache-control') !== IMMUTABLE_CACHE_CONTROL) {
				fail(`image public fetch cache-control was ${response.headers.get('cache-control')}`);
			}
			pass('image public fetch HTTP 200, content-type and cache-control match');
		}
		await store.delete(key);
		pass(`${bucket} delete`);
		if ((await store.list('smoke/')).has(key)) fail(`${bucket} key remains after delete`);
		pass(`${bucket} final list confirms key gone`);
	} finally {
		if (putResult === 'created') await store.delete(key);
	}
}

for (const [bucket, checkPublic] of [[config.imageBucket, true], [config.mastersBucket, false]] as const) {
	try {
		await runBucket(bucket, checkPublic);
	} catch (caught) {
		console.error(`FAIL ${caught instanceof Error ? caught.message : String(caught)}`);
		process.exitCode = 1;
	}
}

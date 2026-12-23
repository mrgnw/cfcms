import { restoreMasters } from '../src/lib/server/image-masters-backup.ts';
import { createR2ObjectStore, loadObjectStoreConfig } from '../src/lib/server/object-store.ts';

const config = loadObjectStoreConfig();
if (!config) {
	console.error('restore-image-masters: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_IMAGE_BUCKET, R2_MASTERS_BUCKET and BLOG_IMAGE_BASE_URL');
	process.exit(1);
}

const report = await restoreMasters(createR2ObjectStore(config, config.mastersBucket));
console.log(
	`restored ${report.restored}, skipped ${report.skipped}, conflicts ${report.conflicts.length}, failed ${report.failed.length}`
);
for (const name of report.conflicts) console.error(`${name}: another image row already has the same upload hash`);
for (const { name, reason } of report.failed) console.error(`${name}: ${reason}`);
process.exit(report.failed.length || report.conflicts.length ? 1 : 0);

import assert from 'node:assert/strict';
import { scanImageReferences } from './image-references';
import { getImage, getImageMeta, missingImages, type ImageMeta } from './image-store';
import {
	RECIPE_VERSION, manifestEntry, outputKey, planOutputs, renderOutput, type ManifestEntry, type RecipeOutput
} from './image-recipe';
import { createR2ObjectStore, loadObjectStoreConfig, type ObjectStore } from './object-store';

export const MAX_DERIVED_IMAGES = 50;

export type ImageTarget = { store: ObjectStore; baseUrl: string };
export type LivePost = { path: string; body: string };

export const defaultImageTarget = (): ImageTarget | null => {
	const config = loadObjectStoreConfig();
	if (!config) return null;
	return { store: createR2ObjectStore(config, config.imageBucket), baseUrl: config.imageBaseUrl };
};

export const collectLiveImages = (posts: LivePost[]) => {
	const names = new Set<string>();
	for (const post of posts) {
		const references = scanImageReferences(post.body);
		const [raw] = references.html;
		if (raw) {
			throw new Error(`Raw HTML <img> for /img/${raw} in ${post.path}; use Markdown image syntax`);
		}
		for (const name of references.markdown) {
			if (names.has(name)) continue;
			const [missing] = missingImages([name]);
			if (missing) throw new Error(`Missing image /img/${missing} referenced by ${post.path}`);
			names.add(name);
		}
	}
	return [...names].sort();
};

type Planned = { name: string; meta: ImageMeta; plan: RecipeOutput[]; hash16: string };

const planImage = (name: string): Planned => {
	const meta = getImageMeta(name);
	assert.ok(meta, `image ${name} is in the store`);
	return { name, meta, plan: planOutputs(meta), hash16: name.split('.')[0] };
};

const keyOf = (image: Planned, output: RecipeOutput) =>
	outputKey(RECIPE_VERSION, image.hash16, output.width, output.format);

const uploadMissing = async (store: ObjectStore, images: Planned[]) => {
	const listed = await store.list(`r${RECIPE_VERSION}/`);
	const work = images
		.map((image) => ({ image, outputs: image.plan.filter((output) => !listed.has(keyOf(image, output))) }))
		.filter((item) => item.outputs.length > 0);
	if (work.length > MAX_DERIVED_IMAGES) {
		throw new Error(`${work.length} images need derived outputs; publish at most ${MAX_DERIVED_IMAGES} new images at a time`);
	}
	for (const { image, outputs } of work) {
		const master = getImage(image.name);
		assert.ok(master, `image ${image.name} is in the store`);
		for (const output of outputs) {
			const rendered = await renderOutput(master.data, output);
			await store.putIfAbsent(keyOf(image, output), rendered.bytes, rendered.contentType);
		}
	}
};

export const prepareImageManifest = async (posts: LivePost[], target: ImageTarget | null) => {
	const names = collectLiveImages(posts);
	if (names.length === 0) return null;
	if (!target) throw new Error('image store is not configured');
	if (!target.baseUrl) throw new Error('BLOG_IMAGE_BASE_URL is not set');
	const images = names.map(planImage);
	await uploadMissing(target.store, images);
	const manifest: Record<string, ManifestEntry> = {};
	for (const image of images) manifest[image.name] = manifestEntry(image.name, target.baseUrl, image.plan, image.meta);
	return manifest;
};

export const renderManifest = (manifest: Record<string, ManifestEntry>) => `${JSON.stringify(manifest, null, '\t')}\n`;

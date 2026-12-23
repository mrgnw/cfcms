import assert from 'node:assert/strict';
import sharp from 'sharp';

export const RECIPE_VERSION = 1;
export const MAX_INPUT_PIXELS = 50_000_000;

const AVIF_WIDTHS = [560, 1120] as const;
const FALLBACK_WIDTH = 1120;
const AVIF_OPTIONS = { quality: 60, effort: 4 } as const;
const JPEG_OPTIONS = { quality: 80, mozjpeg: true } as const;
const HASH16 = /^[0-9a-f]{16}$/;

export type MasterInfo = {
	width: number;
	height: number;
	frames: number;
	hasAlpha: boolean;
	format: string;
};

export type RecipeOutput = { width: number | 'orig'; format: string };

export type ManifestEntry = {
	width: number;
	height: number;
	src: string;
	sources: { type: string; srcset: string }[];
};

const CONTENT_TYPES: Record<string, string> = {
	avif: 'image/avif',
	jpg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	gif: 'image/gif'
};

export function contentType(format: string): string {
	const type = CONTENT_TYPES[format];
	assert(type, `unknown image format: ${format}`);
	return type;
}

function assertMaster(master: MasterInfo): void {
	assert(Number.isInteger(master.width) && master.width > 0, 'master width must be a positive integer');
	assert(Number.isInteger(master.height) && master.height > 0, 'master height must be a positive integer');
	assert(Number.isInteger(master.frames) && master.frames >= 1, 'master frames must be at least 1');
	assert(master.format in CONTENT_TYPES, `unknown master format: ${master.format}`);
}

export function planOutputs(master: MasterInfo): RecipeOutput[] {
	assertMaster(master);
	if (master.frames > 1) return [{ width: 'orig', format: master.format }];
	const widths = new Set(AVIF_WIDTHS.map((width) => Math.min(width, master.width)));
	const outputs: RecipeOutput[] = [...widths].map((width) => ({ width, format: 'avif' }));
	outputs.push({ width: Math.min(FALLBACK_WIDTH, master.width), format: master.hasAlpha ? 'png' : 'jpg' });
	return outputs;
}

export function outputKey(recipe: number, hash16: string, width: number | 'orig', format: string): string {
	assert(Number.isInteger(recipe) && recipe >= 1, 'recipe must be a positive integer');
	assert(HASH16.test(hash16), `hash16 must be 16 lowercase hex characters: ${hash16}`);
	assert(width === 'orig' || (Number.isInteger(width) && width > 0), 'width must be a positive integer or orig');
	assert(format in CONTENT_TYPES, `unknown image format: ${format}`);
	return `r${recipe}/${hash16}/${width}.${format}`;
}

export async function renderOutput(
	masterBytes: Uint8Array,
	output: RecipeOutput
): Promise<{ bytes: Buffer; contentType: string }> {
	const type = contentType(output.format);
	if (output.width === 'orig') return { bytes: Buffer.from(masterBytes), contentType: type };
	const open = () => sharp(masterBytes, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS });
	const { width, height } = await open().metadata();
	assert(width && height, 'image has no readable dimensions');
	if (width * height > MAX_INPUT_PIXELS) {
		throw new Error(`image is ${width}x${height}, over the ${MAX_INPUT_PIXELS} pixel limit`);
	}
	const image = open()
		.autoOrient()
		.resize({ width: output.width, withoutEnlargement: true })
		.toColourspace('srgb');
	const encoded =
		output.format === 'avif'
			? image.avif(AVIF_OPTIONS)
			: output.format === 'jpg'
				? image.jpeg(JPEG_OPTIONS)
				: output.format === 'png'
					? image.png()
					: null;
	assert(encoded, `recipe ${RECIPE_VERSION} does not render ${output.format}`);
	return { bytes: await encoded.toBuffer(), contentType: type };
}

export function manifestEntry(
	name: string,
	baseUrl: string,
	plan: RecipeOutput[],
	masterDims: { width: number; height: number }
): ManifestEntry {
	const hash16 = name.split('.')[0];
	assert(HASH16.test(hash16), `image name must start with 16 hex characters: ${name}`);
	assert(!baseUrl.endsWith('/'), 'baseUrl must not end with a slash');
	const url = ({ width, format }: RecipeOutput) => `${baseUrl}/${outputKey(RECIPE_VERSION, hash16, width, format)}`;
	const orig = plan.find((output) => output.width === 'orig');
	if (orig) {
		assert(plan.length === 1, 'an animated plan has only the orig output');
		return { width: masterDims.width, height: masterDims.height, src: url(orig), sources: [] };
	}
	const fallback = plan.find((output) => output.format !== 'avif');
	assert(fallback && typeof fallback.width === 'number', 'plan has no fallback output');
	const avif = plan.filter((output) => output.format === 'avif');
	assert(avif.length > 0, 'plan has no avif output');
	return {
		width: fallback.width,
		height: Math.max(1, Math.round((masterDims.height * fallback.width) / masterDims.width)),
		src: url(fallback),
		sources: [{ type: 'image/avif', srcset: avif.map((output) => `${url(output)} ${output.width}w`).join(', ') }]
	};
}

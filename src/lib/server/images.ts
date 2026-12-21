import sharp from 'sharp';

export const imageContentTypes = {
	jpg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	gif: 'image/gif',
	avif: 'image/avif'
} as const;

export type ImageExtension = keyof typeof imageContentTypes;

export const maxImagePixels = 50_000_000;
const thumbnailEdge = 64;

export class ImageRejected extends Error {
	status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const imageName = /^[0-9a-f]{16}\.(jpg|png|webp|gif|avif)$/;

export const imageExtension = (name: string): ImageExtension | null =>
	(imageName.exec(name)?.[1] as ImageExtension | undefined) ?? null;

const startsWith = (data: Buffer, signature: Buffer, offset = 0) =>
	data.subarray(offset, offset + signature.length).equals(signature);

const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const gif87 = Buffer.from('GIF87a');
const gif89 = Buffer.from('GIF89a');
const riff = Buffer.from('RIFF');
const webp = Buffer.from('WEBP');
const webpChunks = ['VP8 ', 'VP8L', 'VP8X'].map((tag) => Buffer.from(tag));
const ftyp = Buffer.from('ftyp');
const brands = (names: string[]) => names.map((brand) => Buffer.from(brand));
const avifBrands = brands(['avif', 'avis']);
const heicBrands = brands(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);

const hasBrand = (data: Buffer, wanted: Buffer[]) => {
	if (!startsWith(data, ftyp, 4)) return false;
	const size = data.readUInt32BE(0);
	const majorBrandOffset = size === 1 ? 16 : 8;
	if (data.length < majorBrandOffset + 8) return false;
	const end = size === 1 ? Number(data.readBigUInt64BE(8)) : size || data.length;
	const compatibleBrandsOffset = majorBrandOffset + 8;
	if (end < compatibleBrandsOffset || end > data.length || end % 4 !== 0) return false;
	if (wanted.some((brand) => startsWith(data, brand, majorBrandOffset))) return true;
	for (let offset = compatibleBrandsOffset; offset < end; offset += 4) {
		if (wanted.some((brand) => startsWith(data, brand, offset))) return true;
	}
	return false;
};

export const detectImageExtension = (data: Buffer): ImageExtension | 'heic' | null => {
	if (startsWith(data, jpeg)) return 'jpg';
	if (startsWith(data, png)) return 'png';
	if (startsWith(data, gif87) || startsWith(data, gif89)) return 'gif';
	if (startsWith(data, riff) && startsWith(data, webp, 8)
		&& webpChunks.some((chunk) => startsWith(data, chunk, 12))) return 'webp';
	if (hasBrand(data, avifBrands)) return 'avif';
	if (hasBrand(data, heicBrands)) return 'heic';
	return null;
};

export type ImageProbe = {
	width: number;
	height: number;
	frames: number;
	hasAlpha: boolean;
	gainMap: boolean;
};

const sharpFormats: Record<ImageExtension, string> = {
	jpg: 'jpeg', png: 'png', webp: 'webp', gif: 'gif', avif: 'heif'
};

const decodeOptions = { limitInputPixels: maxImagePixels, failOn: 'error', animated: false } as const;

const unreadable = (extension: ImageExtension) =>
	new ImageRejected(422, `Image is not a valid ${extension.toUpperCase()} file`);

export const probeImage = async (data: Buffer, extension: ImageExtension): Promise<ImageProbe> => {
	try {
		const meta = await sharp(data, decodeOptions).metadata();
		if (meta.format !== sharpFormats[extension] || !meta.width || !meta.height) throw unreadable(extension);
		const turned = (meta.orientation ?? 1) >= 5;
		const width = turned ? meta.height : meta.width;
		const height = turned ? meta.width : meta.height;
		if (width * height > maxImagePixels) throw new ImageRejected(413, 'Image exceeds 50 megapixels');
		await sharp(data, decodeOptions).rotate().resize(thumbnailEdge, thumbnailEdge, { fit: 'inside' })
			.raw().toBuffer();
		return {
			width,
			height,
			frames: meta.pages ?? 1,
			hasAlpha: meta.hasAlpha ?? false,
			gainMap: Boolean((meta as { gainMap?: unknown }).gainMap)
		};
	} catch (caught) {
		if (caught instanceof ImageRejected) throw caught;
		if (caught instanceof Error && /pixel limit/.test(caught.message)) {
			throw new ImageRejected(413, 'Image exceeds 50 megapixels');
		}
		throw unreadable(extension);
	}
};

export type Master = { data: Buffer; format: ImageExtension };

export const chooseMaster = async (upload: Buffer, format: ImageExtension, _probe: ImageProbe): Promise<Master> =>
	({ data: upload, format });


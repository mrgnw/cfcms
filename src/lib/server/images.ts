import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { imageDirectory } from './paths';

export const imageContentTypes = {
	jpg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
	gif: 'image/gif',
	avif: 'image/avif'
} as const;

type ImageExtension = keyof typeof imageContentTypes;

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
const avifBrands = ['avif', 'avis'].map((brand) => Buffer.from(brand));

const isAvif = (data: Buffer) => {
	if (!startsWith(data, ftyp, 4)) return false;
	const size = data.readUInt32BE(0);
	const majorBrandOffset = size === 1 ? 16 : 8;
	if (data.length < majorBrandOffset + 8) return false;
	const end = size === 1 ? Number(data.readBigUInt64BE(8)) : size || data.length;
	const compatibleBrandsOffset = majorBrandOffset + 8;
	if (end < compatibleBrandsOffset || end > data.length || end % 4 !== 0) return false;
	if (avifBrands.some((brand) => startsWith(data, brand, majorBrandOffset))) return true;
	for (let offset = compatibleBrandsOffset; offset < end; offset += 4) {
		if (avifBrands.some((brand) => startsWith(data, brand, offset))) return true;
	}
	return false;
};

export const detectImageExtension = (data: Buffer): ImageExtension | null => {
	if (startsWith(data, jpeg)) return 'jpg';
	if (startsWith(data, png)) return 'png';
	if (startsWith(data, gif87) || startsWith(data, gif89)) return 'gif';
	if (startsWith(data, riff) && startsWith(data, webp, 8)
		&& webpChunks.some((chunk) => startsWith(data, chunk, 12))) return 'webp';
	if (isAvif(data)) return 'avif';
	return null;
};

export const imageFileInfo = (path: string) => lstat(path).catch((caught: NodeJS.ErrnoException) => {
	if (caught.code === 'ENOENT' || caught.code === 'ENOTDIR') return null;
	throw caught;
});

export const imageDirectoryExists = async (create = false) => {
	for (const directory of [dirname(imageDirectory), imageDirectory]) {
		if (create) await mkdir(directory).catch((caught: NodeJS.ErrnoException) => {
			if (caught.code !== 'EEXIST') throw caught;
		});
		if (!(await imageFileInfo(directory))?.isDirectory()) return false;
	}
	return true;
};

export const storeImage = async (data: Buffer, extension: ImageExtension) => {
	const hash = createHash('sha256').update(data).digest('hex').slice(0, 16);
	const name = `${hash}.${extension}`;
	const path = join(imageDirectory, name);
	if (!await imageDirectoryExists(true)) throw new Error('Blog image directory is unavailable');

	const existing = await imageFileInfo(path);
	if (existing) {
		if (!existing.isFile()) throw new Error('Blog image path is occupied');
		return name;
	}

	const temporary = join(dirname(imageDirectory), `.image-${randomUUID()}.tmp`);
	try {
		await writeFile(temporary, data, { flag: 'wx' });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
	return name;
};

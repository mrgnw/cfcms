import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { ImageRejected, maxImagePixels, probeImage, type ImageExtension, type ImageProbe } from './images';

const run = promisify(execFile);

export type Master = { data: Buffer; format: ImageExtension };
export type MasterOptions = { sipsPath?: string };

export const maxMasterPixels = 24_000_000;
const keepRatio = { numerator: 3, denominator: 4 };
const encodeTimeoutSeconds = 60;
const sipsTimeoutMs = 30_000;
const sipsOutputBytes = 64 * 1024;
const defaultSipsPath = '/usr/bin/sips';

const keptAsUploaded = (probe: ImageProbe, format: ImageExtension) =>
	probe.frames > 1 || format === 'avif' || probe.gainMap || probe.width * probe.height > maxMasterPixels;

const maxWaitingEncodes = 3;

export const createEncodeQueue = (maxWaiting: number) => {
	let tail: Promise<void> = Promise.resolve();
	let pending = 0;
	return <T>(task: () => Promise<T>): Promise<T> => {
		if (pending > maxWaiting) {
			return Promise.reject(new ImageRejected(503, 'Too many images are being processed. Try again in a moment.'));
		}
		pending += 1;
		const result = tail.then(task);
		tail = result.then(
			() => undefined,
			() => undefined
		);
		return result.finally(() => {
			pending -= 1;
		});
	};
};

const serialized = createEncodeQueue(maxWaitingEncodes);

const encodeAvif = (source: Buffer) =>
	serialized(async () => {
		try {
			return await sharp(source, { limitInputPixels: maxImagePixels, failOn: 'error', animated: false })
				.timeout({ seconds: encodeTimeoutSeconds })
				.autoOrient()
				.keepIccProfile()
				.avif({ quality: 80, chromaSubsampling: '4:4:4', effort: 4, bitdepth: 8 })
				.toBuffer();
		} catch (caught) {
			if (caught instanceof Error && /timeout/i.test(caught.message)) {
				throw new ImageRejected(503, `Image encode took more than ${encodeTimeoutSeconds} seconds`);
			}
			throw caught;
		}
	});

const smallEnough = (avif: Buffer, upload: Buffer) =>
	avif.length * keepRatio.denominator <= upload.length * keepRatio.numerator;

export const chooseMaster = async (upload: Buffer, format: ImageExtension, probe: ImageProbe): Promise<Master> => {
	assert.ok(upload.length > 0);
	if (keptAsUploaded(probe, format)) return { data: upload, format };
	const avif = await encodeAvif(upload);
	assert.ok(avif.length > 0);
	return smallEnough(avif, upload) ? { data: avif, format: 'avif' } : { data: upload, format };
};

const heicUnreadable = () => new ImageRejected(422, 'Image is not a valid HEIC file');
const heicTooBig = () => new ImageRejected(413, 'HEIC image exceeds 24 megapixels');

const sips = async (sipsPath: string, args: string[]) => {
	try {
		return (await run(sipsPath, args, { timeout: sipsTimeoutMs, maxBuffer: sipsOutputBytes })).stdout;
	} catch (caught) {
		if (caught instanceof Error && 'code' in caught && caught.code === 'ENOENT') {
			throw new ImageRejected(415, 'HEIC upload needs macOS sips, which is not available on this server');
		}
		throw heicUnreadable();
	}
};

const pixelCount = (report: string) => {
	const width = Number(/pixelWidth:\s*(\d+)/.exec(report)?.[1]);
	const height = Number(/pixelHeight:\s*(\d+)/.exec(report)?.[1]);
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw heicUnreadable();
	return width * height;
};

const decodeHeic = async (upload: Buffer, sipsPath: string) => {
	const directory = await mkdtemp(join(tmpdir(), 'cms-heic-'));
	try {
		const input = join(directory, 'input.heic');
		const output = join(directory, 'output.png');
		await writeFile(input, upload);
		const size = await sips(sipsPath, ['-g', 'pixelWidth', '-g', 'pixelHeight', input]);
		if (pixelCount(size) > maxMasterPixels) throw heicTooBig();
		await sips(sipsPath, ['-s', 'format', 'png', input, '--out', output]);
		return await readFile(output);
	} catch (caught) {
		if (caught instanceof ImageRejected) throw caught;
		throw heicUnreadable();
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
};

export const masterFromHeic = async (upload: Buffer, options: MasterOptions = {}) => {
	assert.ok(upload.length > 0);
	const decoded = await decodeHeic(upload, options.sipsPath ?? defaultSipsPath);
	let probe: ImageProbe;
	try {
		probe = await probeImage(decoded, 'png');
	} catch (caught) {
		if (caught instanceof ImageRejected && caught.status === 413) throw heicTooBig();
		throw heicUnreadable();
	}
	if (probe.width * probe.height > maxMasterPixels) throw heicTooBig();
	const avif = await encodeAvif(decoded);
	assert.ok(avif.length > 0);
	return { probe, master: { data: avif, format: 'avif' } satisfies Master };
};

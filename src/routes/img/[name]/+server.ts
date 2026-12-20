import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { imageContentTypes, imageDirectoryExists, imageExtension } from '#lib/server/images.js';
import { imageDirectory } from '#lib/server/paths.js';
import type { RequestHandler } from './$types';

const notFound = () => new Response(null, { status: 404 });

export const GET: RequestHandler = async ({ params }) => {
	const extension = imageExtension(params.name);
	if (!extension || !await imageDirectoryExists()) return notFound();

	const file = await open(join(imageDirectory, params.name),
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
	).catch((caught: NodeJS.ErrnoException) => {
		if (caught.code === 'ENOENT' || caught.code === 'ENOTDIR' || caught.code === 'ELOOP') return null;
		throw caught;
	});
	if (!file) return notFound();

	try {
		const meta = await file.stat();
		if (meta.isFile()) {
			const body = file.readableWebStream({ autoClose: true }) as unknown as ReadableStream<Uint8Array>;
			return new Response(body, {
				headers: {
					'Content-Type': imageContentTypes[extension],
					'Content-Length': String(meta.size),
					'X-Content-Type-Options': 'nosniff'
				}
			});
		}
	} catch (caught) {
		await file.close();
		throw caught;
	}
	await file.close();
	return notFound();
};

import { json } from '@sveltejs/kit';
import { storeImage } from '#lib/server/image-store.js';
import { ImageRejected, detectImageExtension } from '#lib/server/images.js';
import type { RequestHandler } from './$types';

const maxFileBytes = 10 * 1024 * 1024;
const maxBodyBytes = maxFileBytes + 64 * 1024;

class ImageUploadTooLarge extends Error {}

const readImageForm = (body: ReadableStream<Uint8Array>, contentType: string) => {
	let bytes = 0;
	// The Node adapter destroys the socket on cancellation and drains unread bytes after responding.
	const limited = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			bytes += chunk.byteLength;
			if (bytes > maxBodyBytes) throw new ImageUploadTooLarge();
			controller.enqueue(chunk);
		}
	}), { preventCancel: true });
	return new Response(limited, { headers: { 'Content-Type': contentType } }).formData();
};

const uploadError = (status: number, error: string) => json({ error }, { status });
const tooLarge = () => uploadError(413, 'Image exceeds the 10 MB limit');

export const POST: RequestHandler = async ({ request }) => {
	const contentType = request.headers.get('content-type');
	if (!request.body || !contentType || !/^multipart\/form-data\s*;/i.test(contentType)) {
		return uploadError(400, 'Expected a multipart form with one file field');
	}
	if (Number(request.headers.get('content-length')) > maxBodyBytes) return tooLarge();

	let form: FormData;
	try {
		form = await readImageForm(request.body, contentType);
	} catch (caught) {
		if (caught instanceof ImageUploadTooLarge) return tooLarge();
		if (caught instanceof Error && 'status' in caught && caught.status === 413) return tooLarge();
		return uploadError(400, 'Invalid multipart form');
	}

	const fields = form.entries();
	const first = fields.next().value;
	if (first?.[0] !== 'file' || !(first[1] instanceof File) || !fields.next().done) {
		return uploadError(400, 'Expected exactly one file field');
	}
	const file = first[1];
	if (file.size > maxFileBytes) return tooLarge();

	const data = Buffer.from(await file.arrayBuffer());
	const extension = detectImageExtension(data);
	if (extension === 'heic') return uploadError(415, 'HEIC upload is not supported yet');
	if (!extension) return uploadError(415, 'Unsupported image type');

	try {
		const name = await storeImage(data, extension);
		return json({ url: `/img/${name}`, name, bytes: data.length });
	} catch (caught) {
		if (caught instanceof ImageRejected) return uploadError(caught.status, caught.message);
		console.error('Image upload failed', caught);
		return uploadError(500, 'Could not store image');
	}
};

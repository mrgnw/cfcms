import { getImage } from '#lib/server/image-store.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ params }) => {
	const image = getImage(params.name);
	if (!image) return new Response(null, { status: 404 });
	return new Response(image.data as BodyInit, {
		headers: {
			'Content-Type': image.contentType,
			'Content-Length': String(image.data.byteLength),
			'X-Content-Type-Options': 'nosniff'
		}
	});
};

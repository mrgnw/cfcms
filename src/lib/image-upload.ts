export const MAX_IMAGES_PER_DROP = 10;

const IMAGE_URL = /^\/img\/[0-9a-f]{16}\.(jpg|png|webp|gif|avif)$/;

export type ImageStatus = { text: string; error: boolean };

export function imageFiles(data: DataTransfer | null, kind: 'paste' | 'drop'): File[] {
	if (!data || data.files.length === 0) return [];
	const images = Array.from(data.files).filter((file) => file.type.startsWith('image/'));
	if (kind === 'paste' && images.length > 0 && isTextPaste(data, images)) return [];
	return images;
}

// ponytail: tag-stripping regex, not a DOM parse; enough to tell an <img> wrapper from prose.
const htmlText = (html: string) =>
	html
		.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '')
		.replace(/<[^>]*>/g, '')
		.replace(/&nbsp;|&#160;/g, ' ')
		.trim();

function isTextPaste(data: DataTransfer, images: File[]): boolean {
	const html = data.getData('text/html');
	if (htmlText(html) !== '') return true;
	const text = data.getData('text/plain').trim();
	if (text === '' || html !== '') return false;
	const names = new Set(images.map((file) => file.name));
	return !text.split(/\r?\n/).every((line) => names.has(line.trim()));
}

export function altFromName(name: string): string {
	if (name === 'image.png') return '';
	const stem = name.replace(/\.[^.]*$/, '');
	return stem.replace(/[-_]+/g, ' ').replace(/[[\]\\]/g, '').replace(/\s+/g, ' ').trim();
}

export async function uploadImage(file: File, fetchFn: typeof fetch = fetch): Promise<string> {
	const body = new FormData();
	body.append('file', file);
	let res: Response;
	try {
		res = await fetchFn('/api/images', { method: 'POST', body });
	} catch {
		throw new Error('network error');
	}
	const data = await res.json().catch(() => null);
	if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`);
	if (typeof data?.url !== 'string' || !IMAGE_URL.test(data.url)) throw new Error('unexpected server response');
	return data.url;
}

// ponytail: one upload batch at a time across editors; a queue if overlapping drops become common.
let busy = false;
let errorShown = false;

export async function insertImages(
	files: File[],
	insert: (markdown: string) => boolean | Promise<boolean>,
	report: (status: ImageStatus) => void,
	fetchFn: typeof fetch = fetch
): Promise<void> {
	const fail = (text: string) => {
		errorShown = true;
		report({ text, error: true });
	};
	const progress = (text: string) => {
		if (!errorShown) report({ text, error: false });
	};
	if (files.length === 0) return;
	if (busy) return fail('Wait for the current image upload to finish');
	if (files.length > MAX_IMAGES_PER_DROP) return fail(`Add at most ${MAX_IMAGES_PER_DROP} images at once`);
	busy = true;
	errorShown = false;
	try {
		for (const [i, file] of files.entries()) {
			progress(`Uploading image ${i + 1} of ${files.length}…`);
			let url: string;
			try {
				url = await uploadImage(file, fetchFn);
			} catch (e) {
				return fail(`Image upload failed: ${(e as Error).message}`);
			}
			if (!(await insert(`![${altFromName(file.name)}](${url})`))) return;
		}
		progress('');
	} finally {
		busy = false;
	}
}

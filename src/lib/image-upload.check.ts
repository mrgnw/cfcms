import assert from 'node:assert/strict';
import { altFromName, imageFiles, insertImages, uploadImage, type ImageStatus } from './image-upload.ts';

const png = new File([new Uint8Array([1])], 'my-cat_photo.png', { type: 'image/png' });
const pasted = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
const pdf = new File([new Uint8Array([1])], 'doc.pdf', { type: 'application/pdf' });

const transfer = (files: File[], text = '', html = '') =>
	({
		files,
		getData: (type: string) => (type === 'text/plain' ? text : type === 'text/html' ? html : '')
	}) as unknown as DataTransfer;

assert.deepEqual(imageFiles(null, 'drop'), []);
assert.deepEqual(imageFiles(transfer([png, pdf]), 'drop'), [png]);
assert.deepEqual(imageFiles(transfer([png], 'hello'), 'paste'), []);
assert.deepEqual(imageFiles(transfer([png], '  '), 'paste'), [png]);
assert.deepEqual(imageFiles(transfer([png], 'hello'), 'drop'), [png]);
assert.deepEqual(imageFiles(transfer([png], 'my-cat_photo.png'), 'paste'), [png]);
assert.deepEqual(imageFiles(transfer([png, pasted], 'my-cat_photo.png\nimage.png'), 'paste'), [png, pasted]);
assert.deepEqual(imageFiles(transfer([png], 'my-cat_photo.png\nnotes.txt'), 'paste'), []);
const imgHtml = '<meta charset="utf-8"><img src="https://example.com/cat.png" alt="cat">';
assert.deepEqual(imageFiles(transfer([pasted], '', imgHtml), 'paste'), [pasted]);
assert.deepEqual(imageFiles(transfer([pasted], 'https://example.com/cat.png', imgHtml), 'paste'), [pasted]);
assert.deepEqual(imageFiles(transfer([pasted], 'A cat', '<p>A cat <img src="x.png"></p>'), 'paste'), []);
assert.deepEqual(imageFiles(transfer([pasted], '', '<style>p{}</style><img src="x.png">&nbsp;'), 'paste'), [pasted]);
assert.deepEqual(imageFiles(transfer([pdf], ''), 'paste'), []);

assert.equal(altFromName('my-cat_photo.png'), 'my cat photo');
assert.equal(altFromName('image.png'), '');
assert.equal(altFromName('a [b] c.jpg'), 'a b c');
assert.equal(altFromName('noext'), 'noext');
assert.equal(altFromName('archive.tar.gz'), 'archive.tar');

const url = '/img/0123456789abcdef.png';
const reply = (status: number, body: unknown) => (async () =>
	new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

assert.equal(await uploadImage(png, reply(200, { url, name: '0123456789abcdef.png', bytes: 1 })), url);
await assert.rejects(uploadImage(png, reply(415, { error: 'not an image' })), /not an image/);
await assert.rejects(uploadImage(png, reply(500, 'x')), /HTTP 500/);
await assert.rejects(uploadImage(png, reply(200, { url: 'javascript:alert(1)' })), /unexpected/);
await assert.rejects(
	uploadImage(png, (async () => { throw new TypeError('boom'); }) as unknown as typeof fetch),
	/network error/
);

async function run(files: File[], fetchFn: typeof fetch) {
	const inserted: string[] = [];
	const statuses: ImageStatus[] = [];
	await insertImages(files, (md) => inserted.push(md) > 0, (s) => void statuses.push(s), fetchFn);
	return { inserted, statuses };
}

const ok = reply(200, { url });
let r = await run([png, pasted], ok);
assert.deepEqual(r.inserted, [`![my cat photo](${url})`, `![](${url})`]);
assert.deepEqual(r.statuses.at(-1), { text: '', error: false });

r = await run([png], reply(413, { error: 'too large' }));
assert.deepEqual(r.inserted, []);
assert.deepEqual(r.statuses.at(-1), { text: 'Image upload failed: too large', error: true });

let calls = 0;
r = await run(Array(11).fill(png), (async () => { calls++; return new Response('{}'); }) as unknown as typeof fetch);
assert.equal(calls, 0);
assert.deepEqual(r.inserted, []);
assert.equal(r.statuses[0].error, true);

r = await run([], ok);
assert.deepEqual(r.statuses, []);

let release = () => {};
const held = (async () => {
	await new Promise<void>((resolve) => (release = resolve));
	return new Response(JSON.stringify({ url }));
}) as unknown as typeof fetch;
const firstStatuses: ImageStatus[] = [];
const firstInserted: string[] = [];
const first = insertImages([png], (md) => firstInserted.push(md) > 0, (st) => void firstStatuses.push(st), held);
r = await run([png], ok);
assert.deepEqual(r.inserted, []);
assert.deepEqual(r.statuses, [{ text: 'Wait for the current image upload to finish', error: true }]);
release();
await first;
assert.deepEqual(firstInserted, [`![my cat photo](${url})`]);
assert.deepEqual(firstStatuses, [{ text: 'Uploading image 1 of 1…', error: false }]);

r = await run([png], ok);
assert.deepEqual(r.statuses.at(-1), { text: '', error: false });

const goneStatuses: ImageStatus[] = [];
await insertImages([png, png], () => false, (st) => void goneStatuses.push(st), ok);
assert.deepEqual(goneStatuses, [{ text: 'Uploading image 1 of 2…', error: false }]);

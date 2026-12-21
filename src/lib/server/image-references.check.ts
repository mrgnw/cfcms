import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractImageReferences, scanImageReferences } from './image-references.ts';

test('extracts unique local image names from Markdown destinations', () => {
	const body = [
		'![an [alt] label](/img/0123456789abcdef.png "Title")',
		'> ![](< /img/1111111111111111.gif>)',
		'> ![](</img/fedcba9876543210.webp>)',
		'![duplicate](/img/0123456789abcdef.png?size=full#preview)',
		'[download](/img/2222222222222222.jpg)',
		'![reference][photo]',
		'',
		'[photo]: /img/3333333333333333.avif',
		'[unused]: /img/4444444444444444.avif'
	].join('\n');
	assert.deepEqual(extractImageReferences(body), [
		'0123456789abcdef.png',
		'fedcba9876543210.webp',
		'2222222222222222.jpg',
		'3333333333333333.avif'
	]);
});

test('ignores remote URLs, malformed local paths and Markdown examples in code', () => {
	const body = [
		'![remote](https://example.test/img/0123456789abcdef.png)',
		'![relative](img/0123456789abcdef.png)',
		'![traversal](/img/../0123456789abcdef.png)',
		'![svg](/img/0123456789abcdef.svg)',
		'![suffix](/img/0123456789abcdef.png.bak)',
		'`![example](/img/0123456789abcdef.png)`',
		'',
		'```markdown',
		'![example](/img/0123456789abcdef.png)',
		'```'
	].join('\n');
	assert.deepEqual(extractImageReferences(body), []);
});

test('raw HTML img tags are reported separately and never count as Markdown references', () => {
	const body = [
		'<img alt="a" src="/img/5555555555555555.png">',
		'',
		"Inline <img src='/img/6666666666666666.jpg' /> tag.",
		'',
		'<figure><img src=/img/7777777777777777.gif></figure>',
		'',
		'`<img src="/img/8888888888888888.png">`',
		'',
		'![ok](/img/9999999999999999.png)'
	].join('\n');
	const references = scanImageReferences(body);
	assert.deepEqual(references.markdown, ['9999999999999999.png']);
	assert.deepEqual(references.html.sort(), [
		'5555555555555555.png',
		'6666666666666666.jpg',
		'7777777777777777.gif'
	]);
	assert.deepEqual(extractImageReferences(body), ['9999999999999999.png']);
});

test('raw HTML sources written with entities, srcset or picture are still reported', () => {
	const body = [
		'<img src="&#47;img/aaaaaaaaaaaaaaaa.png">',
		'',
		'<img src="&#x2F;img&#x2f;bbbbbbbbbbbbbbbb.jpg">',
		'',
		'<img src="&sol;img&sol;cccccccccccccccc.gif">',
		'',
		'<figure><img src=&#47;img/dddddddddddddddd.webp></figure>',
		'',
		'<img src="/img/eeeeeeeeeeeeeeee&period;avif">',
		'',
		'<img alt="a > b" src="/img/ffffffffffffffff.png">',
		'',
		'<picture>',
		'<source srcset="/img/1010101010101010.avif 1x, /img/2020202020202020.webp 2x" type="image/avif">',
		'<source srcset=&#47;img/3030303030303030.png>',
		'<img src="https://example.test/fallback.png">',
		'</picture>',
		'',
		'<IMG SRC="/img/4040404040404040.png">',
		'',
		'<img srcset="/img/5050505050505050.jpg 2x">'
	].join('\n');
	assert.deepEqual(scanImageReferences(body).html.sort(), [
		'1010101010101010.avif',
		'2020202020202020.webp',
		'3030303030303030.png',
		'4040404040404040.png',
		'5050505050505050.jpg',
		'aaaaaaaaaaaaaaaa.png',
		'bbbbbbbbbbbbbbbb.jpg',
		'cccccccccccccccc.gif',
		'dddddddddddddddd.webp',
		'eeeeeeeeeeeeeeee.avif',
		'ffffffffffffffff.png'
	]);
	assert.deepEqual(scanImageReferences(body).markdown, []);
});

test('entity-encoded or srcset HTML references in code and non-image tags are ignored', () => {
	const body = [
		'`<img src="&#47;img/aaaaaaaaaaaaaaaa.png">`',
		'',
		'```html',
		'<picture><source srcset="/img/bbbbbbbbbbbbbbbb.avif"></picture>',
		'```',
		'',
		'<img src="&#47;img/../aaaaaaaaaaaaaaaa.png">',
		'',
		'<img src="&#xD800;img/aaaaaaaaaaaaaaaa.png">',
		'',
		'<a href="/img/cccccccccccccccc.png">link</a>',
		'',
		'<source srcset="https://example.test/img/dddddddddddddddd.png 1x">'
	].join('\n');
	assert.deepEqual(scanImageReferences(body), { markdown: [], html: [] });
});

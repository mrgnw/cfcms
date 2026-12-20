import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractImageReferences } from './image-references.ts';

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

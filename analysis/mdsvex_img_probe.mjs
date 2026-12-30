// Does a rehype plugin in the blog's mdsvex see Markdown images as `img` elements, and raw HTML <img> too?
// node analysis/mdsvex_img_probe.mjs BLOG_DIR
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const blog = resolve(process.argv[2]);
const require = createRequire(join(blog, 'package.json'));
const { compile } = await import(pathToFileURL(require.resolve('mdsvex')).href);
const seen = [];
const walk = (node) => {
	if (node.type === 'element' && node.tagName === 'img') {
		seen.push({ kind: 'element', src: node.properties.src, alt: node.properties.alt });
		node.tagName = 'picture';
		node.children = [
			{ type: 'element', tagName: 'source', properties: { type: 'image/avif', srcset: 'https://img.example/r1/a/560.avif 560w' }, children: [] },
			{ type: 'element', tagName: 'img', properties: { src: 'https://img.example/r1/a/1120.jpg', alt: node.properties.alt, width: 1120, height: 840 }, children: [] }
		];
		node.properties = {};
		return;
	}
	if (node.type === 'raw' && /<img\b/.test(node.value)) seen.push({ kind: 'raw', value: node.value });
	for (const child of node.children ?? []) walk(child);
};
const source = '---\ntitle: t\n---\n\nText ![a {b} "c"](/img/0123456789abcdef.jpg) more.\n\n![ref][x]\n\n<img src="/img/0123456789abcdef.jpg" alt="raw">\n\n[x]: /img/fedcba9876543210.png\n';
const out = await compile(source, { extensions: ['.svx'], rehypePlugins: [() => walk] });
console.log(JSON.stringify(seen, null, 1));
console.log(out.code);

import { fromMarkdown } from 'mdast-util-from-markdown';
import { imageExtension } from './images';

type MarkdownNode = {
	type: string;
	url?: string;
	value?: string;
	identifier?: string;
	children?: MarkdownNode[];
};

const localImageName = (url: string) => {
	if (!url.startsWith('/img/')) return null;
	const name = url.slice('/img/'.length).split(/[?#]/, 1)[0];
	return imageExtension(name) ? name : null;
};

const htmlTag = /<(img|source)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const htmlAttribute = /[\s/](src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const namedEntities: Record<string, string> = {
	sol: '/',
	period: '.',
	lowbar: '_',
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	tab: '',
	newline: ''
};

const decodeAttribute = (value: string) =>
	value
		.replace(/&(?:#(x[0-9a-f]+|[0-9]+);?|([a-z]+);)/gi, (entity, number: string | undefined, name: string | undefined) => {
			if (name !== undefined) return namedEntities[name.toLowerCase()] ?? entity;
			const code = number![0] === 'x' || number![0] === 'X' ? Number.parseInt(number!.slice(1), 16) : Number.parseInt(number!, 10);
			return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity;
		})
		.replace(/[\t\n\r]/g, '')
		.trim();

const srcsetUrls = (srcset: string) => srcset.split(',').map((candidate) => candidate.trim().split(/\s+/, 1)[0]);

const htmlImageUrls = (html: string) => {
	const urls: string[] = [];
	for (const [tag] of html.matchAll(htmlTag)) {
		for (const attribute of tag.matchAll(htmlAttribute)) {
			const value = decodeAttribute(attribute[2] ?? attribute[3] ?? attribute[4]);
			if (attribute[1].toLowerCase() === 'src') urls.push(value);
			else urls.push(...srcsetUrls(value));
		}
	}
	return urls;
};

export type ImageReferences = { markdown: string[]; html: string[] };

export const scanImageReferences = (body: string): ImageReferences => {
	const markdown = new Set<string>();
	const html = new Set<string>();
	const definitions = new Map<string, string>();
	const references = new Set<string>();
	const pending: MarkdownNode[] = [fromMarkdown(body)];

	while (pending.length > 0) {
		const node = pending.pop()!;
		if (node.type === 'definition' && node.identifier !== undefined && node.url !== undefined) {
			if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
		}
		if ((node.type === 'imageReference' || node.type === 'linkReference') && node.identifier !== undefined) {
			references.add(node.identifier);
		}
		if ((node.type === 'image' || node.type === 'link') && node.url !== undefined) {
			const name = localImageName(node.url);
			if (name) markdown.add(name);
		}
		if (node.type === 'html' && node.value !== undefined) {
			for (const url of htmlImageUrls(node.value)) {
				const name = localImageName(url);
				if (name) html.add(name);
			}
		}
		if (node.children) {
			for (let index = node.children.length - 1; index >= 0; index -= 1) {
				pending.push(node.children[index]);
			}
		}
	}

	for (const reference of references) {
		const url = definitions.get(reference);
		if (url === undefined) continue;
		const name = localImageName(url);
		if (name) markdown.add(name);
	}
	return { markdown: [...markdown], html: [...html] };
};

export const extractImageReferences = (body: string): string[] => scanImageReferences(body).markdown;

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

const htmlImageSource = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const htmlImageUrls = (html: string) =>
	[...html.matchAll(htmlImageSource)].map((match) => match[1] ?? match[2] ?? match[3]);

export const extractImageReferences = (body: string): string[] => {
	const names = new Set<string>();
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
			if (name) names.add(name);
		}
		if (node.type === 'html' && node.value !== undefined) {
			for (const url of htmlImageUrls(node.value)) {
				const name = localImageName(url);
				if (name) names.add(name);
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
		if (name) names.add(name);
	}
	return [...names];
};

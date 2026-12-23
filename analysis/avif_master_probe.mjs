// Side checks for docs/adr/0006. Usage: node analysis/avif_master_probe.mjs SHARP_DIR CORPUS_DIR BLOG_IMAGES_DIR
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [sharpDir, corpus, blogImages] = process.argv.slice(2);
const sharp = createRequire(join(sharpDir, 'node_modules/'))('sharp');
const master = (input) => sharp(input).autoOrient().keepIccProfile().avif({ quality: 80, effort: 4 }).timeout({ seconds: 10 });

for (const name of readdirSync(blogImages).filter((entry) => entry.endsWith('.png'))) {
	const input = readFileSync(join(blogImages, name));
	const webp = await sharp(input).webp({ lossless: true, effort: 4 }).toBuffer();
	const avif = await master(input).toBuffer();
	console.log(name, 'png', input.length, 'lossless webp', (webp.length / input.length).toFixed(2), 'avif q80 4:4:4', (avif.length / input.length).toFixed(2));
}

const files = ['shots', 'full'].flatMap((group) => readdirSync(join(corpus, group)).map((name) => join(corpus, group, name)));
const times = [];
for (const file of files) {
	const input = readFileSync(file);
	const start = performance.now();
	await master(input).toBuffer();
	times.push(Math.round(performance.now() - start));
}
times.sort((a, b) => a - b);
console.log('q80 4:4:4 encode ms: n', times.length, 'median', times[times.length >> 1], 'max', times.at(-1), 'peak MB', Math.round(process.resourceUsage().maxRSS / 1048576));

try {
	await sharp(join(corpus, 'photos/Google_Pixel_2.jpg')).avif({ quality: 80 }).timeout({ seconds: 1 }).toBuffer();
	console.log('timeout: not hit');
} catch (error) {
	console.log('timeout error:', error.message.slice(0, 80));
}

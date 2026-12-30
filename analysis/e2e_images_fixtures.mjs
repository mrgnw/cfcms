import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const root = process.argv[2];
const blog = join(root, 'blog');
const files = join(root, 'files');
mkdirSync(join(blog, 'content'), { recursive: true });
mkdirSync(files, { recursive: true });
const extra = process.argv[3] === 'extra';
const git = (...args) => execFileSync('git', ['-C', blog, ...args], { stdio: 'pipe' });
if (!extra) {
	git('init', '-q', '-b', 'main');
	git('config', 'user.name', 'e2e');
	git('config', 'user.email', 'e2e@example.test');
	git('config', 'commit.gpgsign', 'false');
	writeFileSync(join(blog, 'content/.gitkeep'), '');
	git('add', '.');
	git('commit', '-qm', 'init');
}

const ui = (width, height, tag) => {
	const rects = [`<rect width="${width}" height="${height}" fill="#f5f6f8"/>`, `<rect width="${width}" height="64" fill="#1f2937"/>`, `<rect width="280" height="${height}" y="64" fill="#e5e7eb"/>`];
	for (let i = 0; i < 12; i += 1) rects.push(`<rect x="320" y="${120 + i * 110}" width="${900 + (i % 3) * 200}" height="80" rx="8" fill="#ffffff" stroke="#d1d5db"/>`);
	rects.push(`<text x="340" y="48" font-size="28" fill="#fff" font-family="Helvetica">${tag}</text>`);
	return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rects.join('')}</svg>`);
};
if (extra) {
	await sharp(ui(640, 400, 'ar-paste')).png().toFile(join(files, 'shot-ar.png'));
	await sharp(ui(640, 400, 'ar-jpeg')).jpeg({ quality: 85 }).toFile(join(files, 'photo-ar.jpg'));
	await sharp(ui(800, 500, 'ar-drop')).png().toFile(join(files, 'my-chart.png'));
	process.exit(0);
}
await sharp(ui(640, 400, 'small')).png().toFile(join(files, 'shot.png'));
await sharp(ui(640, 400, 'jpeg')).jpeg({ quality: 85 }).toFile(join(files, 'photo.jpg'));
await sharp(ui(800, 500, 'drop')).png().toFile(join(files, 'my-diagram.png'));
await sharp(ui(2560, 1600, 'large')).png({ compressionLevel: 1 }).toFile(join(files, 'large.png'));
writeFileSync(join(files, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
writeFileSync(join(files, 'garbage.png'), Buffer.from('this is not a png at all, just text\n'.repeat(100)));
const big = await sharp({ create: { width: 3000, height: 3000, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).png({ compressionLevel: 0 }).toBuffer();
writeFileSync(join(files, 'toobig.png'), big.length > 12e6 ? big : Buffer.concat([big, Buffer.alloc(12e6 - big.length + 1024)]));

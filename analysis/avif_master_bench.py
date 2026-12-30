"""Master-format evidence for docs/adr/0006: original vs lossless vs lossy AVIF (4:4:4, 4:2:0) on screenshots.

uv run --with numpy --with scikit-image --with pillow python -I analysis/avif_master_bench.py SCRATCH_DIR SHARP_DIR CROPS_DIR [INPUT_DIR]

SCRATCH_DIR/corpus comes from analysis/screenshot_corpus.py. SHARP_DIR holds node_modules/sharp.
INPUT_DIR, if given, replaces the corpus with the PNG, JPEG and HEIC files in one directory (not recursive).
Crop sheets go to CROPS_DIR. Results go to SCRATCH_DIR/results.json. HEIC needs macOS sips.
"""

import json
import statistics
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps, features
from skimage.metrics import structural_similarity

scratch = Path(sys.argv[1]).resolve()
sharp_dir = Path(sys.argv[2]).resolve()
crops_dir = Path(sys.argv[3]).resolve()
input_dir = Path(sys.argv[4]).resolve() if len(sys.argv) > 4 else None
bench = Path(__file__).with_suffix('.mjs')
out = scratch / 'encoded'
max_inputs = 60
metric_window = (3000, 2000)
Image.MAX_IMAGE_PIXELS = 60_000_000
assert features.check('avif'), 'Pillow without AVIF support'


def sips(*args: str) -> None:
	subprocess.run(['sips', *args], check=True, capture_output=True, timeout=300)


def node(mode: str, files: list[Path]) -> list[dict]:
	if not files:
		return []
	done = subprocess.run(
		['node', str(bench), str(sharp_dir), str(out), mode, *map(str, files)],
		capture_output=True,
		text=True,
		timeout=3600,
	)
	assert done.returncode == 0, done.stderr[-2000:]
	return json.loads(done.stdout.strip().splitlines()[-1])['rows']


def alpha_samples(shots: list[Path]) -> list[Path]:
	target_dir = scratch / 'corpus/alpha'
	target_dir.mkdir(parents=True, exist_ok=True)
	made = []
	for shot in shots[:2]:
		target = target_dir / f'window-{shot.name}'
		if not target.exists():
			window = Image.open(shot).convert('RGBA')
			margin = 112
			canvas = Image.new('RGBA', (window.width + 2 * margin, window.height + 2 * margin), (0, 0, 0, 0))
			shadow = Image.new('L', canvas.size, 0)
			ImageDraw.Draw(shadow).rectangle(
				(margin, margin + 30, margin + window.width, margin + 30 + window.height), fill=130
			)
			canvas.putalpha(shadow.filter(ImageFilter.GaussianBlur(40)))
			canvas.alpha_composite(window, (margin, margin))
			canvas.save(target.with_suffix('.pil.png'))
			sips('-s', 'format', 'png', str(target.with_suffix('.pil.png')), '--out', str(target))
			target.with_suffix('.pil.png').unlink()
		made.append(target)
	return made


def load(path: Path) -> np.ndarray:
	image = ImageOps.exif_transpose(Image.open(path)).convert('RGBA')
	white = Image.new('RGBA', image.size, (255, 255, 255, 255))
	white.alpha_composite(image)
	pixels = np.asarray(white.convert('RGB'))
	height, width = pixels.shape[:2]
	if width * height > 6_000_000:
		left, top = (width - metric_window[0]) // 2, (height - metric_window[1]) // 2
		pixels = pixels[max(top, 0) : top + metric_window[1], max(left, 0) : left + metric_window[0]]
	return pixels


def chroma(pixels: np.ndarray) -> np.ndarray:
	rgb = pixels.astype(np.float32)
	cb = -0.168736 * rgb[..., 0] - 0.331264 * rgb[..., 1] + 0.5 * rgb[..., 2]
	cr = 0.5 * rgb[..., 0] - 0.418688 * rgb[..., 1] - 0.081312 * rgb[..., 2]
	return np.stack([cb, cr], axis=-1)


def compare(reference: np.ndarray, path: Path) -> dict:
	candidate = load(path)
	assert candidate.shape == reference.shape, (path, candidate.shape, reference.shape)
	error = chroma(reference) - chroma(candidate)
	mse = float(np.mean(error**2))
	return {
		'ssim': round(float(structural_similarity(reference, candidate, channel_axis=2, data_range=255)), 4),
		'chroma_psnr': round(10 * np.log10(255**2 / mse), 1) if mse else 99.0,
		'p999': int(np.percentile(np.abs(reference.astype(np.int16) - candidate.astype(np.int16)), 99.9)),
	}


def crop_box(pixels: np.ndarray, width: int = 180, height: int = 44) -> tuple[int, int]:
	planes = chroma(pixels)
	edges = np.abs(np.diff(planes, axis=1, prepend=planes[:, :1])).sum(-1) + np.abs(
		np.diff(planes, axis=0, prepend=planes[:1])
	).sum(-1)
	integral = np.pad(edges, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
	sums = (
		integral[height:, width:]
		- integral[:-height, width:]
		- integral[height:, :-width]
		+ integral[:-height, :-width]
	)
	top, left = np.unravel_index(int(np.argmax(sums)), sums.shape)
	return int(left), int(top)


def crop_sheets(stem: str, rows: list[tuple[str, Path]]) -> None:
	reference = load(rows[0][1])
	left, top = crop_box(reference)
	zoom, width, height, label = 6, 180, 44, 16
	for part, chunk in enumerate([rows[i : i + 5] for i in range(0, len(rows), 5)]):
		sheet = Image.new('RGB', (width * zoom, len(chunk) * (height * zoom + label)), (40, 40, 40))
		draw = ImageDraw.Draw(sheet)
		for index, (name, path) in enumerate(chunk):
			tile = Image.fromarray(load(path)[top : top + height, left : left + width]).resize(
				(width * zoom, height * zoom), Image.NEAREST
			)
			y = index * (height * zoom + label)
			draw.text((4, y + 2), name, fill=(255, 255, 255))
			sheet.paste(tile, (0, y + label))
		sheet.save(crops_dir / f'{stem}-{part + 1}.png')


def heic_roundtrip(path: Path) -> tuple[Path, Path]:
	target_dir = scratch / 'heic'
	target_dir.mkdir(exist_ok=True)
	heic = path if path.suffix.lower() == '.heic' else target_dir / f'{path.stem}.heic'
	decoded = target_dir / f'{path.stem}.heic.png'
	if not heic.exists():
		sips('-s', 'format', 'heic', str(path), '--out', str(heic))
	if not decoded.exists():
		sips('-s', 'format', 'png', str(heic), '--out', str(decoded))
	return heic, decoded


if input_dir:
	found = sorted(p for p in input_dir.iterdir() if p.suffix.lower() in ('.png', '.jpg', '.jpeg', '.heic'))[
		:max_inputs
	]
	groups = {'input': [p for p in found if p.suffix.lower() != '.heic']}
	heic_sources = [p for p in found if p.suffix.lower() == '.heic']
else:
	shots = sorted((scratch / 'corpus/shots').glob('*.png'))
	groups = {
		'shot': shots,
		'full': sorted((scratch / 'corpus/full').glob('*.png')),
		'alpha': alpha_samples(shots),
		'photo': sorted((scratch / 'corpus/photos').glob('*.jpg')),
	}
	heic_sources = groups['shot'] + groups['full']

out.mkdir(parents=True, exist_ok=True)
crops_dir.mkdir(parents=True, exist_ok=True)
results = []
for group, files in groups.items():
	for row in node('full', files):
		path = next(p for p in files if p.name == row['file'])
		reference = load(path)
		for key, value in row['lossy'].items():
			value |= compare(reference, out / row['stem'] / f'{key}.avif')
		derived_reference = load(out / row['stem'] / 'derived-reference.png')
		for key, value in row['derived'].items():
			value |= compare(derived_reference, out / row['stem'] / f'derived-from-{key}.avif')
		row['group'] = group
		results.append(row)

heic_rows = []
for source in heic_sources:
	heic, decoded = heic_roundtrip(source)
	row = node('lossy', [decoded])[0]
	reference = load(decoded)
	for key, value in row['lossy'].items():
		value |= compare(reference, out / row['stem'] / f'{key}.avif')
	row |= {'group': 'heic', 'source': source.name, 'heicBytes': heic.stat().st_size}
	if source.suffix.lower() == '.png':
		row['heicVsPng'] = compare(load(source), decoded)
		row['pngBytes'] = source.stat().st_size
	heic_rows.append(row)

if not input_dir:
	for stem in (
		'editor-dark-1544x1040',
		'editor-light-1040x720',
		'terminal-1920x1400',
		'dashboard-2400x1600',
		'diff-view-editor-1920x1400',
	):
		source = scratch / 'corpus/shots' / f'{stem}.png'
		keys = ['q90-444', 'q80-444', 'q80-420', 'q65-444', 'q65-420', 'q50-444', 'q50-420']
		rows = [('original png', source)] + [(f'avif {key}', out / stem / f'{key}.avif') for key in keys]
		rows += [
			('heic (sips default)', scratch / 'heic' / f'{stem}.heic.png'),
			('heic then avif q80-444', out / f'{stem}.heic' / 'q80-444.avif'),
		]
		crop_sheets(stem, rows)

(scratch / 'results.json').write_text(json.dumps({'files': results, 'heic': heic_rows}))


def ratio(rows: list[dict], pick, base=lambda row: row['bytes']) -> str:
	values = [pick(row) / base(row) for row in rows]
	total = sum(pick(row) for row in rows) / sum(base(row) for row in rows)
	return (
		f'median {statistics.median(values):.2f} range {min(values):.2f}-{max(values):.2f} total {total:.2f}'
	)


for group in groups:
	rows = [row for row in results if row['group'] == group]
	if not rows:
		continue
	print(
		f'\n== {group}: n={len(rows)} original total {sum(r["bytes"] for r in rows) / 1e3:.0f} KB median {statistics.median(r["bytes"] for r in rows) / 1e3:.0f} KB'
	)
	print(
		'  lossless avif size/original:',
		ratio(rows, lambda r: r['losslessAvif']['bytes']),
		'exact',
		[r['losslessAvif']['exact'] for r in rows].count(True),
		'ms median',
		statistics.median(r['losslessAvif']['ms'] for r in rows),
	)
	print(
		'  lossless webp size/original:',
		ratio(rows, lambda r: r['losslessWebp']['bytes']),
		'ms median',
		statistics.median(r['losslessWebp']['ms'] for r in rows),
	)
	for key in rows[0]['lossy']:
		cells = [r['lossy'][key] for r in rows]
		print(
			f'  {key}: size/original {ratio(rows, lambda r: r["lossy"][key]["bytes"])} | ms median {statistics.median(c["ms"] for c in cells):.0f} max {max(c["ms"] for c in cells)}'
			f' | ssim median {statistics.median(c["ssim"] for c in cells):.4f} min {min(c["ssim"] for c in cells):.4f}'
			f' | chroma psnr median {statistics.median(c["chroma_psnr"] for c in cells):.1f} min {min(c["chroma_psnr"] for c in cells):.1f} | p99.9 err max {max(c["p999"] for c in cells)}'
		)
	for scaled in (True, False):
		subset = [r for r in rows if r['downscaled'] == scaled]
		if not subset:
			continue
		print(f'  derived q60 at width<=1120, downscaled={scaled}, n={len(subset)}:')
		for key in subset[0]['derived']:
			cells = [r['derived'][key] for r in subset]
			deltas = [r['derived'][key]['ssim'] - r['derived']['original']['ssim'] for r in subset]
			print(
				f'    from {key}: ssim median {statistics.median(c["ssim"] for c in cells):.4f} min {min(c["ssim"] for c in cells):.4f} delta vs original median {statistics.median(deltas):+.4f} worst {min(deltas):+.4f} bytes total {sum(c["bytes"] for c in cells) / 1e3:.0f} KB'
			)

if heic_rows:
	print(
		f'\n== heic: n={len(heic_rows)} heic total {sum(r["heicBytes"] for r in heic_rows) / 1e3:.0f} KB median {statistics.median(r["heicBytes"] for r in heic_rows) / 1e3:.0f} KB'
	)
	with_png = [r for r in heic_rows if 'pngBytes' in r]
	if with_png:
		print(
			'  heic size/png:',
			ratio(with_png, lambda r: r['heicBytes'], lambda r: r['pngBytes']),
			'| heic vs png ssim median',
			statistics.median(r['heicVsPng']['ssim'] for r in with_png),
			'min',
			min(r['heicVsPng']['ssim'] for r in with_png),
			'chroma psnr median',
			statistics.median(r['heicVsPng']['chroma_psnr'] for r in with_png),
		)
	for key in heic_rows[0]['lossy']:
		cells = [r['lossy'][key] for r in heic_rows]
		print(
			f'  heic->{key}: size/heic {ratio(heic_rows, lambda r: r["lossy"][key]["bytes"], lambda r: r["heicBytes"])}'
			f' | ssim vs heic median {statistics.median(c["ssim"] for c in cells):.4f} min {min(c["ssim"] for c in cells):.4f} | ms median {statistics.median(c["ms"] for c in cells):.0f}'
		)

"""Evidence for docs/adr/0006: encode cost, master format, generation loss, blob compression, SQLite blobs.

uv run --with httpx --with numpy --with scikit-image --with pillow python -I analysis/image_pipeline_bench.py SCRATCH_DIR BLOG_DIR [SECTIONS]

Downloads test images into SCRATCH_DIR, installs sharp there, and prints JSON sections. Writes nothing in the repo.
"""

import json
import subprocess
import sys
import zlib
from compression import zstd
from pathlib import Path

import httpx
import numpy as np
from PIL import Image
from skimage.metrics import peak_signal_noise_ratio, structural_similarity

scratch = Path(sys.argv[1]).resolve()
blog = Path(sys.argv[2]).resolve()
sections = set(sys.argv[3].split(',')) if len(sys.argv) > 3 else {'recipe', 'generation', 'animated', 'memory', 'recompress', 'sqlite'}
bench = Path(__file__).with_suffix('.mjs')
sharp_version = '0.35.6'
fixtures = 'https://raw.githubusercontent.com/lovell/sharp/main/test/fixtures/'
downloads = {
	'photo12mp_a.jpg': 'https://picsum.photos/id/1015/4032/3024.jpg',
	'photo12mp_b.jpg': 'https://picsum.photos/id/1039/4032/3024.jpg',
	'photo6mp.jpg': fixtures + '2569067123_aca715a2ee_o.jpg',
	'alpha.png': fixtures + 'alpha-premultiply-2048x1536-paper.png',
	'gainmap.jpg': fixtures + 'gain-map.jpg',
	'oriented6.jpg': fixtures + 'Landscape_6.jpg',
	'p3.png': fixtures + 'p3.png',
	'anim_crash.gif': fixtures + 'Crash_test.gif',
	'anim_squares.gif': fixtures + 'rotating-squares.gif',
	'anim_squares.webp': fixtures + 'rotating-squares.webp',
}


def fetch_inputs() -> dict[str, Path]:
	paths = {}
	client = httpx.Client(follow_redirects=True, timeout=60, headers={'User-Agent': 'image-bench/1.0'})
	for name, url in downloads.items():
		target = scratch / 'inputs' / name.replace('.', '_') / name
		if not target.exists():
			target.parent.mkdir(parents=True, exist_ok=False)
			response = client.get(url)
			response.raise_for_status()
			target.write_bytes(response.content)
		paths[name] = target
	return paths


def node(*args: str) -> dict | list:
	done = subprocess.run(['node', str(bench), *args], capture_output=True, text=True, timeout=1800)
	assert done.returncode == 0, done.stderr[-2000:]
	return json.loads(done.stdout.strip().splitlines()[-1])


def install_sharp() -> None:
	if (scratch / 'node_modules/sharp').exists():
		return
	(scratch / 'package.json').write_text('{"private": true}')
	subprocess.run(
		['npm', 'install', '--no-audit', '--no-fund', f'sharp@{sharp_version}'],
		cwd=scratch,
		check=True,
		capture_output=True,
	)


def luma(path: Path) -> np.ndarray:
	return np.asarray(Image.open(path).convert('L'), dtype=np.float64)


def quality(out_dir: Path, rows: list) -> list:
	for row in rows:
		name = ''.join(c if c.isalnum() or c == '_' else '_' for c in row['file'])
		reference = luma(out_dir / f'{name}.ref.png')
		for key, value in row['derived'].items():
			candidate = luma(out_dir / f'{name}.{key}.png')
			value['ssim'] = round(float(structural_similarity(reference, candidate, data_range=255)), 4)
			value['psnr'] = round(float(peak_signal_noise_ratio(reference, candidate, data_range=255)), 2)
	return rows


def recompress(paths: list[Path]) -> list:
	rows = []
	for path in paths:
		data = path.read_bytes()
		rows.append(
			{
				'file': path.name,
				'bytes': len(data),
				'zlib9_pct': round(100 * len(zlib.compress(data, 9)) / len(data), 2),
				'zstd19_pct': round(100 * len(zstd.compress(data, level=19)) / len(data), 2),
			}
		)
	return rows


scratch.mkdir(parents=True, exist_ok=True)
install_sharp()
inputs = fetch_inputs()
screenshots = sorted((blog / 'static/images').glob('*.png'))
stills = [
	inputs[n]
	for n in (
		'photo12mp_a.jpg',
		'photo12mp_b.jpg',
		'photo6mp.jpg',
		'alpha.png',
		'gainmap.jpg',
		'oriented6.jpg',
		'p3.png',
	)
]
stills += screenshots

if 'recipe' in sections:
	print('RECIPE', json.dumps(node('recipe', str(scratch), '50', *map(str, stills))))

if 'generation' in sections:
	generation_dir = scratch / 'generation'
	generation_dir.mkdir(exist_ok=True)
	generation_inputs = [inputs[n] for n in ('photo12mp_a.jpg', 'photo12mp_b.jpg', 'photo6mp.jpg')] + screenshots[:2]
	rows = node('generation', str(scratch), str(generation_dir), *map(str, generation_inputs))
	print('GENERATION', json.dumps(quality(generation_dir, rows)))

if 'animated' in sections:
	animated = [str(inputs[n]) for n in ('anim_crash.gif', 'anim_squares.gif', 'anim_squares.webp')]
	print('ANIMATED', json.dumps(node('animated', str(scratch), *animated)))

if 'memory' in sections:
	memory = []
	for source in (str(inputs['photo12mp_a.jpg']), 'synthetic48mp'):
		for task in ('recipe', 'master', 'lossless'):
			memory.append(node('mem', str(scratch), source, task))
	print('MEMORY', json.dumps(memory))

if 'recompress' in sections:
	encoded_dir = scratch / 'encoded'
	encoded_dir.mkdir(exist_ok=True)
	encoded = node('encode-samples', str(scratch), str(inputs['photo12mp_a.jpg']), str(encoded_dir))
	samples = [inputs['photo12mp_a.jpg'], *map(Path, encoded), *screenshots[:2], inputs['anim_crash.gif']]
	print('RECOMPRESS', json.dumps(recompress(samples)))

if 'sqlite' in sections:
	print('SQLITE', json.dumps(node('sqlite', str(scratch))))

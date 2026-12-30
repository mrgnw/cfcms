"""Build a screenshot corpus for docs/adr/0006: headless Chrome at 2x, re-encoded by the macOS PNG encoder.

uv run --with httpx python -I analysis/screenshot_corpus.py SCRATCH_DIR REPO_DIR

Writes SCRATCH_DIR/corpus/{shots,full,photos}. Nothing is written in the repo.
"""

import html
import re
import subprocess
import sys
from pathlib import Path

import httpx

scratch = Path(sys.argv[1]).resolve()
repo = Path(sys.argv[2]).resolve()
chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
pages = scratch / 'pages'
corpus = scratch / 'corpus'
photo_base = 'https://raw.githubusercontent.com/drewnoakes/metadata-extractor-images/main/jpg/'
photos = ['Apple iPhone 6 plus.jpg', 'Google Pixel 2.jpg', 'Samsung SM-G935L (Galaxy S7 Edge).jpg']

token = re.compile(
	r'(?P<comment>//[^\n]*)|(?P<string>\'[^\'\n]*\'|"[^"\n]*"|`[^`]*`)|(?P<number>\b\d[\d_]*\b)'
	r'|(?P<keyword>\b(?:import|from|export|const|let|await|async|return|if|else|for|of|throw|new|try|finally|type)\b)'
	r'|(?P<call>\b[A-Za-z_]\w*(?=\())'
)


def highlight(source: str) -> str:
	out, last = [], 0
	for match in token.finditer(source):
		out.append(html.escape(source[last : match.start()]))
		out.append(f'<span class="{match.lastgroup}">{html.escape(match.group())}</span>')
		last = match.end()
	return ''.join(out) + html.escape(source[last:])


def editor(theme: str) -> str:
	source = (repo / 'src/lib/server/publish.ts').read_text()[:6000]
	dark = theme == 'dark'
	colors = (
		'body{background:#1e1e2e;color:#cdd6f4}.comment{color:#6c7086}.string{color:#a6e3a1}.number{color:#fab387}.keyword{color:#cba6f7}.call{color:#89b4fa}.gutter{color:#585b70}'
		if dark
		else 'body{background:#fff;color:#24292f}.comment{color:#6e7781}.string{color:#0a3069}.number{color:#0550ae}.keyword{color:#cf222e}.call{color:#8250df}.gutter{color:#8c959f}'
	)
	lines = highlight(source).split('\n')
	rows = ''.join(
		f'<div><span class="gutter">{n:>4}  </span>{line}</div>' for n, line in enumerate(lines, 1)
	)
	return f'<style>{colors}body{{margin:0;padding:12px;font:13px/1.5 "SF Mono",Menlo,monospace;white-space:pre}}</style>{rows}'


def terminal() -> str:
	log = subprocess.run(
		['git', 'log', '--stat', '-8', '--format=%h %an %ar%n    %s'],
		cwd=repo,
		capture_output=True,
		text=True,
	).stdout
	body = html.escape(log)
	body = re.sub(r'(\++)(-*)$', r'<b class="g">\1</b><b class="r">\2</b>', body, flags=re.M)
	body = re.sub(r'^([0-9a-f]{7}) ', r'<b class="y">\1</b> ', body, flags=re.M)
	style = 'body{margin:0;padding:14px;background:#0c0c0c;color:#d0d0d0;font:13px/1.35 Menlo,monospace;white-space:pre}.g{color:#3fb950}.r{color:#f85149}.y{color:#d29922}.p{color:#58a6ff}'
	return f'<style>{style}</style><b class="p">~/dev/cfcms</b> <b class="g">main</b> $ git log --stat -8\n{body}'


def dashboard() -> str:
	cards = ''.join(
		f'<div class="card"><small>{name}</small><h2>{value}</h2><span class="{tone}">{delta}</span></div>'
		for name, value, delta, tone in [
			('Requests', '1.28M', '+4.2%', 'up'),
			('Errors', '0.31%', '-0.08', 'up'),
			('p95 latency', '184 ms', '+12 ms', 'down'),
			('Cache hit', '96.4%', '+0.6', 'up'),
		]
	)
	bars = ''.join(
		f'<rect x="{20 + i * 22}" y="{150 - h}" width="14" height="{h}" fill="{"#2563eb" if i % 3 else "#f59e0b"}"/>'
		for i, h in enumerate(
			[40, 62, 55, 80, 120, 96, 70, 88, 132, 110, 64, 77, 140, 98, 85, 60, 73, 125, 101, 90]
		)
	)
	line = ' '.join(f'{20 + i * 22},{140 - (i * 37 % 97)}' for i in range(20))
	rows = ''.join(
		f'<tr><td>/journal/post-{i}</td><td>{9000 - i * 613}</td><td>{120 + i * 7} ms</td><td><i class="{"ok" if i % 4 else "bad"}">{"200" if i % 4 else "503"}</i></td></tr>'
		for i in range(12)
	)
	style = (
		'body{margin:0;padding:20px;font:14px -apple-system,sans-serif;background:#f6f7f9;color:#111}'
		'.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.card{background:#fff;border:1px solid #e3e5e8;border-radius:8px;padding:12px}'
		'h2{margin:4px 0}.up{color:#15803d}.down{color:#b91c1c}table{width:100%;border-collapse:collapse;background:#fff;margin-top:12px}'
		'td{padding:6px 10px;border-top:1px solid #eceef1}i{font-style:normal;padding:1px 6px;border-radius:4px;color:#fff}.ok{background:#16a34a}.bad{background:#dc2626}'
	)
	chart = f'<svg viewBox="0 0 480 160" style="width:100%;background:#fff;margin-top:12px">{bars}<polyline points="{line}" fill="none" stroke="#db2777" stroke-width="2"/></svg>'
	return f'<style>{style}</style><div class="grid">{cards}</div>{chart}<table>{rows}</table>'


def prose() -> str:
	text = html.escape((repo / 'docs/adr/0005-post-images-paste-and-drop.md').read_text())
	text = re.sub(r'`([^`]+)`', r'<code>\1</code>', text)
	style = 'body{max-width:680px;margin:24px auto;font:17px/1.6 Georgia,serif;color:#222;white-space:pre-wrap}code{font:14px Menlo,monospace;background:#f2f2f2;color:#b4235a;padding:1px 4px}'
	return f'<style>{style}</style>{text}'


def shoot(url: str, target: Path, width: int, height: int) -> None:
	raw = target.with_suffix('.chrome.png')
	subprocess.run(
		[
			chrome,
			'--headless=new',
			'--hide-scrollbars',
			'--no-first-run',
			'--force-device-scale-factor=2',
			f'--window-size={width},{height}',
			f'--user-data-dir={scratch / "chrome-profile"}',
			'--virtual-time-budget=4000',
			f'--screenshot={raw}',
			url,
		],
		check=True,
		capture_output=True,
		timeout=120,
	)
	subprocess.run(
		['sips', '-s', 'format', 'png', str(raw), '--out', str(target)], check=True, capture_output=True
	)
	raw.unlink()


pages.mkdir(parents=True, exist_ok=True)
generated = {
	'editor-dark': editor('dark'),
	'editor-light': editor('light'),
	'terminal': terminal(),
	'dashboard': dashboard(),
	'prose': prose(),
}
for name, body in generated.items():
	(pages / f'{name}.html').write_text(f'<!doctype html><meta charset="utf-8">{body}')

urls = {path.stem: path.as_uri() for path in sorted((repo / 'mockups').glob('*.html'))}
urls |= {name: (pages / f'{name}.html').as_uri() for name in generated}
sizes = [
	(772, 520),
	(520, 360),
	(960, 700),
	(1200, 800),
	(603, 160),
	(850, 640),
	(1540, 1000),
	(1000, 1100),
	(700, 900),
	(368, 260),
]
(corpus / 'shots').mkdir(parents=True, exist_ok=True)
for index, (name, url) in enumerate(urls.items()):
	width, height = sizes[index % len(sizes)]
	target = corpus / 'shots' / f'{name}-{width * 2}x{height * 2}.png'
	if not target.exists():
		shoot(url, target, width, height)
	print(target.name, target.stat().st_size)

(corpus / 'full').mkdir(exist_ok=True)
full = [('sync-design', 1512, 982), ('editor-dark', 1728, 1117), ('diff-view-editor', 3008, 1692)]
for name, width, height in full:
	target = corpus / 'full' / f'full-{name}-{width * 2}x{height * 2}.png'
	if not target.exists():
		shoot(urls[name], target, width, height)
	print(target.name, target.stat().st_size)

(corpus / 'photos').mkdir(exist_ok=True)
client = httpx.Client(follow_redirects=True, timeout=120, headers={'User-Agent': 'image-bench/1.0'})
for name in photos:
	target = corpus / 'photos' / re.sub(r'[^A-Za-z0-9.]+', '_', name)
	if not target.exists():
		response = client.get(photo_base + name.replace(' ', '%20'))
		response.raise_for_status()
		target.write_bytes(response.content)
	print(target.name, target.stat().st_size)

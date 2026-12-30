# /// script
# requires-python = ">=3.14"
# dependencies = ["httpx"]
# ///
"""Fetch documentation pages into one new directory each, for reading with rg.

uv run analysis/fetch_docs.py OUT_DIR URL [URL ...]
"""

import re
import sys
from pathlib import Path

import httpx

out_dir = Path(sys.argv[1])
urls = sys.argv[2:]
assert urls, 'usage: fetch_docs.py OUT_DIR URL [URL ...]'
assert len(urls) <= 40, 'too many urls'

client = httpx.Client(follow_redirects=True, timeout=30, headers={'User-Agent': 'docs-fetch/1.0'})
for url in urls:
	slug = re.sub(r'[^a-z0-9]+', '-', url.lower().split('://', 1)[1]).strip('-')[:90]
	target = out_dir / slug
	target.mkdir(parents=True, exist_ok=False)
	try:
		response = client.get(url)
	except httpx.HTTPError as error:
		print(f'FAIL {url} {error!r}')
		continue
	body = response.text
	if '<html' in body[:2000].lower():
		body = re.sub(r'(?is)<(script|style|svg|nav|header|footer)\b.*?</\1>', ' ', body)
		body = re.sub(r'(?i)</(p|div|li|tr|h[1-6]|table|pre|dt|dd)>|<br\s*/?>', '\n', body)
		body = re.sub(r'<[^>]+>', ' ', body)
		body = re.sub(r'[ \t]+', ' ', body)
		body = re.sub(r'\n\s*\n+', '\n', body)
	(target / 'page.txt').write_text(body)
	print(f'{response.status_code} {len(body):>8} {target / "page.txt"}  <- {url}')

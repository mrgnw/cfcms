"""Summarise Spotlight index attributes of macOS screenshots. Reads the mdfind output only, never the image files.

uv run python -I analysis/screenshot_index_stats.py MDFIND_OUTPUT
"""

import re
import statistics
import sys
from collections import defaultdict
from pathlib import Path


def deciles(values: list) -> list:
	return [round(q, 2) for q in statistics.quantiles(values, n=10)] if len(values) > 9 else sorted(values)


groups = defaultdict(list)
profiles = defaultdict(int)
kinds = defaultdict(int)
years = defaultdict(lambda: defaultdict(int))
for line in Path(sys.argv[1]).read_text().splitlines():
	fields = dict(re.findall(r'(kMDItem\w+) = (.*?)(?=\s{3}kMDItem|$)', line))
	size = int(fields['kMDItemFSSize'])
	kind = fields['kMDItemContentType'].removeprefix('public.')
	width, height = fields.get('kMDItemPixelWidth', ''), fields.get('kMDItemPixelHeight', '')
	pixels = int(width) * int(height) if width.isdigit() and height.isdigit() else None
	groups[kind].append((size, pixels, int(width) if pixels else None))
	profiles[fields.get('kMDItemProfileName', '(null)')] += 1
	kinds[fields.get('kMDItemScreenCaptureType', '(null)')] += 1
	year = re.search(r'Screen ?[Ss]hot (\d{4})', line)
	years[year.group(1) if year else '?'][kind] += 1

for kind, rows in sorted(groups.items(), key=lambda item: -len(item[1])):
	sizes = [size for size, _, _ in rows]
	known = [(size, pixels, width) for size, pixels, width in rows if pixels and pixels > 10_000]
	print(
		f'{kind}: n={len(rows)} total={sum(sizes) / 1e6:.1f}MB median={statistics.median(sizes) / 1e3:.0f}KB mean={statistics.mean(sizes) / 1e3:.0f}KB'
	)
	print(f'   size deciles KB: {[round(v / 1e3) for v in deciles(sizes)]}')
	if known:
		print(f'   megapixel deciles: {deciles([p / 1e6 for _, p, _ in known])}')
		print(f'   width deciles: {deciles([w for _, _, w in known])}')
		print(
			f'   median bytes/pixel: {statistics.median(s / p for s, p, _ in known):.3f}  wider than 1120px: {sum(w > 1120 for _, _, w in known)}/{len(known)}'
		)
print('profiles', dict(sorted(profiles.items(), key=lambda item: -item[1])[:6]))
print('capture types', dict(kinds))
print('by year', {year: dict(counts) for year, counts in sorted(years.items())})

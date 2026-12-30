#!/usr/bin/env python3
"""Losslessly split request rows for review; retain digest of original VM JSON."""
import hashlib, json, pathlib, sys
source, target = map(pathlib.Path, sys.argv[1:])
target.mkdir(parents=True, exist_ok=False)
raw = (source / 'reload.json').read_bytes()
result = json.loads(raw)
with (target / 'requests.jsonl').open('x') as output:
    for cell in result['cells']:
        for row in cell.pop('probes'):
            output.write(json.dumps({'cell':cell['id'], **row}, separators=(',',':'))+'\n')
        cell['probesFile'] = 'requests.jsonl'
result['rawReloadSha256'] = hashlib.sha256(raw).hexdigest()
(target / 'reload.json').write_text(json.dumps(result, indent=2)+'\n')
for name in ['caddy-runtime.json','final.json','container-stats.json','version.json','images.json','boundaries.json','source-sha256.txt']:
    (target / name).write_bytes((source / name).read_bytes())

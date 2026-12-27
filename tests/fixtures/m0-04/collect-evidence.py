"""Export only known non-secret evidence files; never read config.json or env files."""
import collections
import hashlib
import json
import pathlib
import re
import sys
repo = pathlib.Path.cwd()
runs = sys.argv[1:]
assert runs and all(re.fullmatch('[0-9a-f]{16}', run) for run in runs)
def compact(value):
    if isinstance(value, list):
        return [compact(item) for item in value]
    if not isinstance(value, dict):
        return value
    if 'inventory' in value:
        inv = value['inventory']
        return {
            'version': value['version'], 'databaseReachable': value['databaseReachable'], 'data': value['data'],
            'containers': [{k:c[k] for k in ['id','name','image','state','health','startedAt','restartCount','mounts']} for c in inv['containers']],
            'network': {k:inv['network'][k] for k in ['id','name','created']},
            'volume': {k:inv['volume'][k] for k in ['name','created','labels']},
        }
    return {key:compact(item) for key,item in value.items()}
result = {'runs':[]}
for run in runs:
    root = pathlib.Path('/home/ubuntu/deploydock-m0-04/run-' + run)
    evidence_bytes = (root/'evidence.json').read_bytes()
    evidence = json.loads(evidence_bytes)
    commands = [json.loads(line) for line in (root/'commands.jsonl').read_text().splitlines()]
    selected = [c for c in commands if c['args'][4] in ['build','pull','compose','pause','unpause'] or c['args'][4:6] == ['image','rm']]
    record = {'runId':run,'status':evidence['status'], 'rawEvidenceSha256':hashlib.sha256(evidence_bytes).hexdigest(),
              'commandCount':len(commands),'commandResults':dict(collections.Counter(str(c['code']) for c in commands)),
              'commands':selected}
    if run == runs[-1] or evidence['status'] != 'PASS':
        record['evidence'] = compact(evidence)
    else:
        record['verifiedCases'] = list(evidence['cases'])
    for filename in ['host-evidence.json','readonly-host-evidence.json','environment.json','artifacts.json','subnets.json']:
        if (root/filename).exists():
            record[filename.removesuffix('.json')] = json.loads((root/filename).read_text())
    if (root/'build.log').exists():
        record['buildLogTail']=(root/'build.log').read_text()[-6000:]
    if (root/'app-error.txt').exists():
        record['appFailureLog']=(root/'app-error.txt').read_text()[-3000:]
    record['workerErrors'] = {}
    for error_file in sorted(root.glob('*.worker-error.json')):
        if re.fullmatch(r'[0-9a-f-]{36}\.worker-error\.json', error_file.name):
            error = json.loads(error_file.read_text())
            record['workerErrors'][error_file.name] = {key:error[key] for key in ['name','code','failure','activeResources'] if key in error}
    result['runs'].append(record)
paths = list(repo.glob('packages/docker-poc/src/recovery/*.ts')) + list(repo.glob('tests/fixtures/m0-04/*'))
paths += [repo/p for p in ['pnpm-lock.yaml','packages/docker-poc/package.json','packages/docker-poc/src/resources.ts','packages/docker-poc/src/docker.ts','packages/docker-poc/src/runner.ts','packages/docker-poc/src/policy.ts']]
result['testedSource'] = {str(p.relative_to(repo)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(paths) if p.is_file()}
print(json.dumps(result, indent=2))

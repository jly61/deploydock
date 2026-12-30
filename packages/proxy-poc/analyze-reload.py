#!/usr/bin/env python3
"""Read-only correlation of captured request, control and Caddy runtime timelines."""
import datetime, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
r = json.loads((root / 'reload.json').read_text())
if all('probesFile' in cell for cell in r['cells']):
    rows = [json.loads(line) for line in (root / 'requests.jsonl').read_text().splitlines()]
    for cell in r['cells']:
        cell['probes'] = [{k:v for k,v in row.items() if k != 'cell'} for row in rows if row['cell'] == cell['id']]
logs = json.loads((root / 'caddy-runtime.json').read_text())
def ms(value):
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()*1000
loads = {}
for e in r['timeline']:
    loads.setdefault(e['revision'], {})[e['event']] = e
assert len(loads) == 80
for revision, events in loads.items():
    assert set(events) == {'loadStarted', 'loadCompleted', 'revisionWriteStarted', 'revisionWriteAcknowledged'}
    assert events['loadCompleted']['status'] == 200
    assert [ms(events[k]['at']) for k in ['loadStarted','loadCompleted','revisionWriteStarted','revisionWriteAcknowledged']] == sorted(ms(e['at']) for e in events.values())
shutdowns = [x for x in logs if x.get('msg') == 'servers shutting down with eternal grace period']
failures = []
for cell in r['cells']:
    assert len(cell['probes']) >= 500 and cell['status'] == 'PASS'
    assert cell['sse']['complete'] and cell['sse']['duplicates'] == 0
    for request in cell['probes']:
        assert request['ms'] > 0 and ms(request['endedAt']) >= ms(request['startedAt'])
        if request['complete'] and request['status'] == 200 and request['text'] == 'B':
            continue
        start, end = ms(request['startedAt']), ms(request['endedAt'])
        overlaps = [rev for rev, ev in loads.items() if start <= ms(ev['loadCompleted']['at']) and end >= ms(ev['loadStarted']['at'])]
        near = min(shutdowns, key=lambda e: abs(e['ts']*1000-start))
        failures.append({'cell':cell['id'], 'client':request['client'], 'request':request['request'],
                         'startedAt':request['startedAt'], 'endedAt':request['endedAt'], 'ms':request['ms'],
                         'error':request['error'], 'reusedSocket':request['reusedSocket'],
                         'overlappingLoadRevisions':overlaps, 'nearestShutdown':near,
                         'requestStartMinusShutdownMs':start-near['ts']*1000})
assert len(r['cells']) == 8 and r['finalRevision'] == 80
print(json.dumps({'runStatus':r['status'], 'switches':len(loads),
    'clock':'same VM UTC; wall timestamps 1ms resolution, durations monotonic',
    'cells':[{k:c[k] for k in ['id','summary','sse']} for c in r['cells']],
    'requests':sum(len(c['probes']) for c in r['cells']),
    'failures':len(failures), 'failedRequestsOverlappingLoad':sum(bool(f['overlappingLoadRevisions']) for f in failures),
    'failureCorrelation':failures, 'caddyRuntimeRecords':len(logs), 'shutdownRecords':len(shutdowns)}, indent=2))

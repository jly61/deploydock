"""Read-only inventory verification, also usable after an interrupted experiment."""
import json
import pathlib
import re
import subprocess
import sys
root = pathlib.Path(sys.argv[1])
assert re.fullmatch(r'/home/ubuntu/deploydock-m0-04/run-[0-9a-f]{16}', str(root))
run = root.name[4:]
prefix = 'ddm004-' + run + '-'
def docker(*args):
    return subprocess.check_output(['sudo', '-n', 'docker', *args], text=True).strip()
def lines(text):
    return sorted(filter(None, text.splitlines()))
before = json.loads((root / 'before.json').read_text())
after = {
    'containers': docker('ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}} {{.State}}'),
    'networks': docker('network', 'ls', '--no-trunc', '--format', '{{.ID}} {{.Name}}'),
    'volumes': docker('volume', 'ls', '--format', '{{.Name}}'),
}
for kind in before:
    assert lines(before[kind]) == [row for row in lines(after[kind]) if prefix not in row]
owned = []
for row in lines(after['containers']):
    cid, name, state = row.split()
    if not name.startswith(prefix):
        continue
    assert state == 'exited'
    assert docker('inspect', '--format', '{{index .Config.Labels "io.deploydock.poc.run"}}', cid) == run
    owned.append({'id': cid, 'name': name, 'state': state, 'exitCode': int(docker('inspect', '--format', '{{.State.ExitCode}}', cid))})
result = {'status':'PASS','existingResourcesUnchanged':True,'containers':owned,
          'networks':[row for row in lines(after['networks']) if prefix in row],
          'volumes':[row for row in lines(after['volumes']) if prefix in row],
          'disk':subprocess.check_output(['df','-B1','/'],text=True)}
(root / 'readonly-host-evidence.json').write_text(json.dumps(result,indent=2)+'\n')
print(json.dumps(result))

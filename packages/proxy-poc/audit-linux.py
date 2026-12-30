"""Read-only audit of a completed, explicitly selected PoC run."""
import datetime
import json
import os
import pathlib
import re
import socket
import subprocess
import sys

assert socket.gethostname() == 'deploydock-test' and os.getuid() == 1000
run = sys.argv[1]
assert re.fullmatch('[0-9a-f]{16}', run)
root = pathlib.Path('/home/ubuntu/deploydock-m0-06') / run
ids = subprocess.check_output(['sudo', '-n', 'docker', 'ps', '-aq', '--filter', 'label=deploydock.run=' + run], text=True).split()
assert ids
patterns = [rb'dd_session=', rb'Bearer [A-Za-z0-9_-]+', rb'[?&](?:token|session|password)=', rb'postgres(?:ql)?://[^\s"@]+:[^\s"@]+@']
bytes_checked = 0
for cid in ids:
    info = json.loads(subprocess.check_output(['sudo', '-n', 'docker', 'inspect', cid], text=True))[0]
    assert info['Config']['Labels']['deploydock.poc'] == 'm0-06'
    assert not info['State']['Running']
    log = subprocess.check_output(['sudo', '-n', 'docker', 'logs', cid], stderr=subprocess.STDOUT, timeout=10)
    bytes_checked += len(log)
    assert not any(re.search(pattern, log, re.IGNORECASE) for pattern in patterns), 'CREDENTIAL_PATTERN_FOUND'
result = {'at': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'run': run, 'status': 'PASS', 'stoppedContainers': len(ids), 'logBytesChecked': bytes_checked, 'credentialPatternsFound': 0, 'scope': 'Raw cookie marker, Bearer, credential query parameters and credential-bearing PG URLs; pattern audit, not exhaustive unknown-secret proof'}
path = root / 'evidence' / 'log-audit.json'
with path.open('x') as file:
    json.dump(result, file, indent=2)
    file.write('\n')
path.chmod(0o600)
print(json.dumps(result))

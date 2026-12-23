"""Read-only final evidence collector, executed as ubuntu on the authorized VM."""
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys

assert socket.gethostname() == 'deploydock-test'
assert os.getuid() == 1000
base = Path('/home/ubuntu/deploydock-m0-02')

def docker(*args):
    return subprocess.check_output(['sudo', '-n', 'docker', *args], text=True, timeout=30).strip()

runs = []
for run_id in sys.argv[1:]:
    assert re.fullmatch('[a-f0-9]{16}', run_id)
    root = base / ('run-' + run_id)
    evidence = json.loads((root / 'work/evidence.json').read_text())
    ids = docker('ps', '-aq', '--no-trunc', '--filter', 'label=io.deploydock.poc.run=' + run_id).splitlines()
    containers = []
    for item in ids:
        value = json.loads(docker('inspect', '--format', '{"id":{{json .Id}},"name":{{json .Name}},"state":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},"labels":{{json .Config.Labels}},"user":{{json .Config.User}},"privileged":{{json (index .HostConfig "Privileged")}},"readonlyRoot":{{json (index .HostConfig "ReadonlyRootfs")}},"capDrop":{{json (index .HostConfig "CapDrop")}},"securityOpt":{{json (index .HostConfig "SecurityOpt")}},"groupAdd":{{json (index .HostConfig "GroupAdd")}},"tmpfs":{{json (index .HostConfig "Tmpfs")}},"memory":{{json (index .HostConfig "Memory")}},"pidsLimit":{{json (index .HostConfig "PidsLimit")}},"ports":{{json (index .HostConfig "PortBindings")}}}', item))
        assert value['labels']['io.deploydock.poc.run'] == run_id
        assert value['state'] in ['exited', 'created']
        containers.append(value)
    resources = {}
    for kind in ['network', 'volume']:
        names = docker(kind, 'ls', '--format', '{{.Name}}', '--filter', 'label=io.deploydock.poc.run=' + run_id).splitlines()
        resources[kind] = []
        for name in names:
            field = '.Id' if kind == 'network' else '.Name'
            details = ',"internal":{{json .Internal}},"containers":{{json .Containers}}' if kind == 'network' else ',"created":{{json .CreatedAt}},"options":{{json .Options}}'
            item = json.loads(docker(kind, 'inspect', '--format', '{"id":{{json ' + field + '}},"name":{{json .Name}},"labels":{{json .Labels}},"driver":{{json .Driver}}' + details + '}', name))
            assert item['labels']['io.deploydock.poc.run'] == run_id
            resources[kind].append(item)
    permissions = {}
    for relative in ['work', 'work/evidence.json', 'master.fixture']:
        s = (root / relative).stat()
        permissions[relative] = {'uid': s.st_uid, 'gid': s.st_gid, 'mode': oct(s.st_mode & 0o777)}
    try:
        (root / 'master.fixture').read_bytes()
        master_denied = False
    except PermissionError:
        master_denied = True
    other_uid = subprocess.run(['sudo', '-n', 'setpriv', '--reuid=2000', '--regid=2000', '--clear-groups', 'test', '-r', str(root / 'work')], check=False).returncode
    assert master_denied and other_uid == 1
    runs.append({'runId': run_id, 'checks': evidence['checks'], 'containers': containers, 'resources': resources, 'permissions': permissions, 'ubuntuCannotReadRootFixture': master_denied, 'uid2000DirectoryReadExit': other_uid})
no_group = subprocess.run(['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', 'info', '--format', '{{.Name}}'], env={'PATH': '/usr/bin:/bin', 'HOME': str(base)}, capture_output=True, text=True, check=False, timeout=15)
assert no_group.returncode != 0 and 'permission denied' in no_group.stderr.lower()
disk = shutil.disk_usage('/')
print(json.dumps({'host': socket.gethostname(), 'arch': os.uname().machine, 'runs': runs, 'unprivilegedDocker': {'exit': no_group.returncode, 'permissionDenied': True}, 'disk': {'totalBytes': disk.total, 'usedBytes': disk.used, 'freeBytes': disk.free}, 'dockerDiskUsage': docker('system', 'df')}, indent=2))

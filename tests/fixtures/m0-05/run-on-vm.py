"""M0-05 isolated VM harness; stops only its own new container, preserves all volumes."""
import json
import os
import pathlib
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import time

assert platform.node() == 'deploydock-test' and platform.system() == 'Linux'
assert os.getuid() == 1000 and platform.machine() == 'aarch64'
os.umask(0o077)
source = pathlib.Path(__file__).resolve().parents[3]
base = pathlib.Path('/home/ubuntu/dd05')
base.mkdir(mode=0o700, exist_ok=True)
assert base.resolve() == base and base.stat().st_uid == 1000
run = secrets.token_hex(8)
root = base / run
root.mkdir(mode=0o700)
name = 'dd05-' + run
label = 'deploydock.m005.run=' + run
env = {'PATH': '/home/ubuntu/deploydock-m0-02/tools/bin:/home/ubuntu/deploydock-m0-02/tools/node_modules/.bin:/usr/bin:/bin', 'HOME': str(root), 'LANG': 'C'}

def call(args, **kwargs):
    result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=180, **kwargs)
    if result.returncode != 0:
        raise RuntimeError('COMMAND_FAILED: ' + ' '.join(args[:4]))
    return result.stdout.strip()

def docker(*args):
    return call(['/usr/bin/sudo', '-n', 'docker', *args])

def inventory():
    result = {}
    for kind, listing in [('container', ['ps', '-aq']), ('network', ['network', 'ls', '-q']), ('volume', ['volume', 'ls', '-q'])]:
        ids = docker(*listing).split()
        rows = json.loads(docker(kind, 'inspect', *ids)) if ids else []
        if kind == 'container':
            result[kind] = {row['Id']: {'name': row['Name'], 'status': row['State']['Status'], 'started': row['State']['StartedAt'], 'finished': row['State']['FinishedAt']} for row in rows}
        elif kind == 'network':
            result[kind] = {row['Id']: {'name': row['Name'], 'containers': sorted((row.get('Containers') or {}).keys())} for row in rows}
        else:
            result[kind] = {row['Name']: {'created': row.get('CreatedAt'), 'labels': row.get('Labels')} for row in rows}
    return result

before = inventory()
free_before = shutil.disk_usage(root).free
assert free_before > 8 * 1024**3, 'DISK_BUDGET'
report = {'run': run, 'root': str(root), 'diskFreeBeforeBytes': free_before, 'historicalCountsBefore': {key: len(value) for key, value in before.items()}, 'commands': [], 'versions': {'kernel': platform.release(), 'arch': platform.machine(), 'node': call(['node', '--version']), 'docker': docker('--version'), 'git': call(['/usr/bin/git', '--version'])}}
container_id = None
exit_code = 1
try:
    for kind, resource in [('container', name + '-pg'), ('network', name), ('volume', name + '-pg')]:
        existing = subprocess.run(['/usr/bin/sudo', '-n', 'docker', kind, 'inspect', resource], env=env, capture_output=True)
        assert existing.returncode == 1, 'RESOURCE_ALREADY_EXISTS_OR_INSPECT_FAILED'
    # Reuse the M0-04 read-only allocator; do not alter existing networks/routes.
    subnet = json.loads(call(['python3', str(source / 'tests/fixtures/m0-04/select-subnets.py')]))['control']
    network_id = docker('network', 'create', '--subnet', subnet, '--label', label, name)
    docker('volume', 'create', '--label', label, name + '-pg')
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    password = secrets.token_hex(32)
    (root / 'postgres.env').write_text('POSTGRES_USER=poc\nPOSTGRES_DB=poc\nPOSTGRES_PASSWORD=' + password + '\n')
    (root / 'config.json').write_text(json.dumps({'connectionString': 'postgresql://poc:' + password + '@127.0.0.1:' + str(port) + '/poc'}))
    image = 'postgres:17.12-bookworm'
    image_info = json.loads(docker('image', 'inspect', image))[0]
    assert image_info['Architecture'] == 'arm64'
    assert 'postgres@sha256:b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8' in image_info['RepoDigests']
    container_id = docker('run', '-d', '--name', name + '-pg', '--label', label, '--network', name, '--memory', '256m', '--cpus', '0.5', '--pids-limit', '128', '--log-opt', 'max-size=1m', '-p', '127.0.0.1:' + str(port) + ':5432', '--env-file', str(root / 'postgres.env'), '-v', name + '-pg:/var/lib/postgresql/data', image_info['Id'], '-c', 'max_connections=30')
    report['resources'] = {'containerId': container_id, 'containerName': name + '-pg', 'networkId': network_id, 'networkName': name, 'subnet': subnet, 'volume': name + '-pg', 'postgresImageId': image_info['Id'], 'port': '127.0.0.1:' + str(port), 'memoryBytes': 268435456, 'cpus': 0.5}
    for attempt in range(40):
        ready = subprocess.run(['/usr/bin/sudo', '-n', 'docker', 'exec', container_id, 'pg_isready', '-h', '127.0.0.1', '-U', 'poc'], env=env, capture_output=True)
        if ready.returncode == 0:
            break
        time.sleep(0.5)
    else:
        raise RuntimeError('PG_START_TIMEOUT')
    report['postgresVersion'] = docker('exec', container_id, 'psql', '-U', 'poc', '-d', 'poc', '-Atc', 'SHOW server_version')
    args = ['node', str(source / 'packages/auth-poc/dist/experiment.js'), str(root)]
    report['commands'].append(args)
    result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=240, cwd=source)
    # Experiment emits only its structured sanitized evidence; do not persist raw stderr.
    report['experimentExitCode'] = result.returncode
    if (root / 'evidence.json').exists():
        report['experiment'] = json.loads((root / 'evidence.json').read_text())
    exit_code = result.returncode
    if result.returncode == 0:
        report['postgresBusinessValue'] = docker('exec', container_id, 'psql', '-U', 'poc', '-d', 'poc', '-Atc', 'SELECT value FROM business')
except Exception as error:
    report['harnessFailure'] = str(error) if isinstance(error, (RuntimeError, AssertionError)) else type(error).__name__
finally:
    if container_id:
        owned = json.loads(docker('container', 'inspect', container_id))[0]
        assert owned['Id'] == container_id and owned['Name'] == '/' + name + '-pg' and owned['Config']['Labels'].get('deploydock.m005.run') == run
        docker('stop', '--time', '20', container_id)
        stopped = json.loads(docker('container', 'inspect', container_id))[0]
        report['containerFinal'] = {'id': container_id, 'status': stopped['State']['Status'], 'exitCode': stopped['State']['ExitCode']}
    after = inventory()
    unchanged = all(after[kind].get(key) == value for kind, rows in before.items() for key, value in rows.items())
    report['historicalResourcesUnchanged'] = unchanged
    report['diskFreeAfterBytes'] = shutil.disk_usage(root).free
    report['diskGrowthBytes'] = free_before - report['diskFreeAfterBytes']
    report['historicalCountsAfter'] = {key: len(value) for key, value in after.items()}
    report['retention'] = 'Own container stopped; own network, volume and fixture image retained. No delete or global cleanup.'
    if not unchanged or report['diskGrowthBytes'] > 1024**3 or (container_id and report['containerFinal']['exitCode'] != 0):
        exit_code = 1
    (root / 'host-evidence.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))
sys.exit(exit_code)

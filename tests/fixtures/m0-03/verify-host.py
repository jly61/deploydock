"""Read-only final inventory; never reads or emits database credentials."""
import json
import pathlib
import re
import subprocess
import sys

run_root = pathlib.Path(sys.argv[1])
if not re.fullmatch(r"/home/ubuntu/deploydock-m0-03/run-[0-9a-f]{16}", str(run_root)):
    raise SystemExit("INVALID_RUN_ROOT")
run_id = run_root.name[4:]
name = "ddm003-" + run_id


def docker(*args):
    return subprocess.check_output(["sudo", "-n", "docker", *args], text=True).strip()


def rows(text):
    return sorted(line for line in text.splitlines() if line)


containers = docker("ps", "-a", "--format", "{{.ID}} {{.Names}} {{.State}}")
volumes = docker("volume", "ls", "--format", "{{.Name}}")
networks = docker("network", "ls", "--format", "{{.ID}} {{.Name}}")
assert rows((run_root / "before-containers.txt").read_text()) == rows(
    "\n".join(line for line in containers.splitlines() if line.split()[1] != name + "-pg")
)
assert rows((run_root / "before-volumes.txt").read_text()) == rows(
    "\n".join(line for line in volumes.splitlines() if line != name + "-pgdata")
)
assert rows((run_root / "before-networks.txt").read_text()) == rows(
    "\n".join(line for line in networks.splitlines() if line.split()[1] != name + "-net")
)
container = json.loads(docker("inspect", "--format", '{{json .State}}', name + "-pg"))
assert container["Status"] == "exited" and container["ExitCode"] == 0
assert docker("inspect", "--format", '{{index .Config.Labels "io.deploydock.m003.run"}}', name + "-pg") == run_id
network = json.loads(docker("network", "inspect", name + "-net"))[0]
assert network["Internal"] is False
assert network["Labels"]["io.deploydock.m003.run"] == run_id
volume = json.loads(docker("volume", "inspect", name + "-pgdata"))[0]
assert volume["Labels"]["io.deploydock.m003.run"] == run_id
bindings = json.loads(docker("inspect", "--format", "{{json .HostConfig.PortBindings}}", name + "-pg"))
assert bindings["5432/tcp"][0]["HostIp"] == "127.0.0.1"
assert bindings["5432/tcp"][0]["HostPort"].isdigit()
result = {
    "status": "PASS", "runId": run_id, "portBindings": bindings, "existingResourcesUnchanged": True,
    "container": {"id": docker("inspect", "--format", "{{.Id}}", name + "-pg"), "name": name + "-pg", "state": container},
    "network": {"id": network["Id"], "name": network["Name"], "internal": network["Internal"], "members": network["Containers"]},
    "volume": {"name": volume["Name"], "createdAt": volume["CreatedAt"], "labels": volume["Labels"]},
    "disk": subprocess.check_output(["df", "-B1", "/"], text=True),
}
(run_root / "host-evidence.json").write_text(json.dumps(result, indent=2) + "\n")
print("Host inventory PASS; existing resources unchanged; own PG stopped, volume retained")

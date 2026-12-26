#!/bin/sh
# Dedicated fixture only. Every invocation creates new resources; never reset/reuse/delete.
set -eu
umask 077
[ "$(hostname)" = deploydock-test ]
[ "$(id -u)" = 1000 ]
[ "$(uname -m)" = aarch64 ]
[ "$(df --output=avail -B1 / | tail -1)" -gt 8589934592 ]
export PATH=/home/ubuntu/deploydock-m0-02/tools/bin:/home/ubuntu/deploydock-m0-02/tools/node_modules/.bin:/usr/bin:/bin
[ "$(node --version)" = v22.19.0 ]
[ "$(pnpm --version)" = 10.20.0 ]
repo=$(pwd -P)
case "$repo" in /home/ubuntu/deploydock-m0-03/source-*) ;; *) exit 2;; esac
run_id=$(node -e "process.stdout.write(require('node:crypto').randomBytes(8).toString('hex'))")
run_root=/home/ubuntu/deploydock-m0-03/run-$run_id
mkdir -m 700 "$run_root"
name=ddm003-$run_id
sudo -n docker ps -a --format '{{.ID}} {{.Names}} {{.State}}' > "$run_root/before-containers.txt"
sudo -n docker volume ls --format '{{.Name}}' > "$run_root/before-volumes.txt"
sudo -n docker network ls --format '{{.ID}} {{.Name}}' > "$run_root/before-networks.txt"
# Collision checks fail closed. No existing resource is reused.
if sudo -n docker volume inspect "$name-pgdata" >/dev/null 2>&1; then exit 2; fi
if sudo -n docker network inspect "$name-net" >/dev/null 2>&1; then exit 2; fi
if sudo -n docker container inspect "$name-pg" >/dev/null 2>&1; then exit 2; fi
sudo -n docker volume create --label "io.deploydock.m003.run=$run_id" "$name-pgdata" > "$run_root/volume.txt"
sudo -n docker network create --label "io.deploydock.m003.run=$run_id" "$name-net" > "$run_root/network.txt"
node -e "const fs=require('node:fs'),c=require('node:crypto');fs.writeFileSync(process.argv[1], 'POSTGRES_PASSWORD='+c.randomBytes(24).toString('hex')+'\nPOSTGRES_DB=ddm003_'+process.argv[2]+'\n',{mode:384})" "$run_root/pg.env" "$run_id"
# Reserve a free loopback port number, then ask Docker to bind that exact port.
# A collision between probe and bind fails the run; never stop another listener.
port=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})")
container_id=$(sudo -n docker create --name "$name-pg" --label "io.deploydock.m003.run=$run_id" \
  --network "$name-net" -p "127.0.0.1:$port:5432" --memory 384m --cpus 1 --pids-limit 128 \
  --log-opt max-size=1m --log-opt max-file=1 --env-file "$run_root/pg.env" \
  --mount "type=volume,src=$name-pgdata,dst=/var/lib/postgresql/data" \
  postgres:17.12-bookworm -c "cluster_name=$name" -c max_connections=60)
finish() {
  # Stop only the exact container created by this invocation; preserve all data.
  if [ "$(sudo -n docker inspect --format '{{index .Config.Labels "io.deploydock.m003.run"}}' "$container_id")" = "$run_id" ]; then
    sudo -n docker stop "$container_id" > "$run_root/stop.txt"
    sudo -n docker inspect --format '{{.Id}} {{.Name}} {{.State.Status}} {{.State.ExitCode}}' "$container_id" > "$run_root/final-container.txt"
  fi
  df -B1 / > "$run_root/disk.txt"
  python3 "$repo/tests/fixtures/m0-03/verify-host.py" "$run_root"
}
trap finish EXIT
sudo -n docker start "$container_id" > "$run_root/start.txt"
i=0
until sudo -n docker exec "$container_id" pg_isready -U postgres -d "ddm003_$run_id" >/dev/null; do
  i=$((i+1)); [ "$i" -lt 40 ]; sleep 1
done
mapping=$(sudo -n docker port "$container_id" 5432/tcp)
case "$mapping" in 127.0.0.1:[0-9]*) ;; *) exit 2;; esac
[ "$mapping" = "127.0.0.1:$port" ]
printf '%s\n' "$mapping" > "$run_root/port.txt"
node - "$run_root" "$run_id" "$port" "$container_id" <<'NODE'
const fs=require('node:fs');const [root,runId,port,containerId]=process.argv.slice(2);
const password=fs.readFileSync(root+'/pg.env','utf8').split('\n')[0].split('=')[1];
fs.writeFileSync(root+'/config.json',JSON.stringify({runId,port:Number(port),password,containerId}),{mode:384});
NODE
export M003_CONFIG=$run_root/config.json
printf 'run_id=%s\n' "$run_id"
cd "$repo/packages/queue-poc"
node dist/experiment.js

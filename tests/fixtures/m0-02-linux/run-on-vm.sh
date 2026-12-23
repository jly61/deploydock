#!/bin/sh
# Run only after transferring the reviewed bundle to the authorized VM.
set -eu
[ "$(hostname)" = deploydock-test ]
[ "$(id -u)" = 1000 ]
[ "$(uname -m)" = aarch64 ]
[ "$(sudo -n docker info --format '{{.Name}}')" = deploydock-test ]
[ "$(df --output=avail -B1 / | tail -1 | tr -d ' ')" -gt 8000000000 ]
bundle=$(pwd -P)
case "$bundle" in /home/ubuntu/deploydock-m0-02/bundle-*) ;; *) exit 2;; esac
cp /usr/bin/docker ./docker
cp /usr/libexec/docker/cli-plugins/docker-compose ./docker-compose
cp /usr/libexec/docker/cli-plugins/docker-buildx ./docker-buildx
run_id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
root=/home/ubuntu/deploydock-m0-02/run-$run_id
mkdir -m 700 "$root" "$root/work"
printf 'fixture-only-not-a-secret\n' | sudo -n tee "$root/master.fixture" >/dev/null
sudo -n chmod 600 "$root/master.fixture"
printf '%s\n' "$root" > run-root.txt
sudo -n docker build --network=none -f worker.Dockerfile -t "ddm002-worker:$run_id" .
# No daemon TCP endpoint, no privileged container; only worker gets socket GID.
# Worktree uses identical absolute paths in worker and daemon host.
socket_gid=$(stat -c %g /var/run/docker.sock)
sudo -n docker create --name "ddm002-$run_id-worker" --hostname "ddm002-$run_id-worker" \
  --label "io.deploydock.poc.run=$run_id" --label io.deploydock.poc.role=worker \
  --user 1000:1000 --group-add "$socket_gid" --cap-drop ALL --security-opt no-new-privileges \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m --network none --memory 512m --pids-limit 128 \
  --log-opt max-size=1m --log-opt max-file=1 \
  --mount "type=bind,src=$root/work,dst=$root/work" \
  --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock \
  "ddm002-worker:$run_id" "$root/work" > worker-id.txt
# Attach exactly once. Unknown/failed execution must be inspected, never replayed.
sudo -n docker start -a "$(cat worker-id.txt)"
code=$(sudo -n docker inspect --format '{{.State.ExitCode}}' "$(cat worker-id.txt)")
printf 'worker_exit_code=%s\n' "$code"
exit "$code"

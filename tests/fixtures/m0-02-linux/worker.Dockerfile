FROM node:22.19.0-bookworm-slim
# CLI binaries are copied from the explicitly authorized VM, never from Mac.
COPY docker /usr/local/bin/docker
COPY docker-compose docker-buildx /usr/local/lib/docker/cli-plugins/
COPY payload /poc
WORKDIR /poc
USER 1000:1000
ENTRYPOINT ["node", "/poc/packages/docker-poc/dist/experiment.js", "--run-linux-worker"]

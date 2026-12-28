#!/bin/sh
set -eu
umask 077
[ "$(hostname)" = deploydock-test ]
[ "$(id -u)" = 1000 ]
[ "$(uname -m)" = aarch64 ]
case "$(pwd -P)" in /home/ubuntu/deploydock-m0-04/source-*) ;; *) exit 2;; esac
export PATH=/home/ubuntu/deploydock-m0-02/tools/bin:/home/ubuntu/deploydock-m0-02/tools/node_modules/.bin:/usr/bin:/bin
[ "$(node --version)" = v22.19.0 ]
node packages/docker-poc/dist/recovery/experiment.js

#!/usr/bin/env bash
set -ex

# automate tagging with the short commit hash
cd "$(git rev-parse --show-toplevel)"
docker build --no-cache -f docker/opencr/Dockerfile -t itechuw/opencr:$(git rev-parse --short HEAD) .
docker tag itechuw/opencr:$(git rev-parse --short HEAD) itechuw/opencr
docker push itechuw/opencr:$(git rev-parse --short HEAD)
docker push itechuw/opencr:latest
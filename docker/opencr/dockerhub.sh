#!/usr/bin/env bash
set -ex

# automate tagging with the short commit hash
cd "$(git rev-parse --show-toplevel)"
docker build --no-cache -f docker/opencr/Dockerfile -t intrahealth/opencr:$(git rev-parse --short HEAD) .
docker tag intrahealth/opencr:$(git rev-parse --short HEAD) intrahealth/opencr
docker push intrahealth/opencr:$(git rev-parse --short HEAD)
docker push intrahealth/opencr:latest
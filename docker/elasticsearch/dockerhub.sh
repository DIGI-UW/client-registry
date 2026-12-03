#!/usr/bin/env bash
set -ex

# automate tagging with the short commit hash
docker build --no-cache -t itechuw/elasticsearch:$(git rev-parse --short HEAD) -f "$(dirname "$0")/Dockerfile" "$(dirname "$0")/../../matching-plugin"
docker tag itechuw/elasticsearch:$(git rev-parse --short HEAD) itechuw/elasticsearch
docker push itechuw/elasticsearch:$(git rev-parse --short HEAD)
docker push itechuw/elasticsearch:latest
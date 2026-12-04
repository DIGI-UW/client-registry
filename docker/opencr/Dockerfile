# Builds OpenCR from this checkout. The build context is the repository root:
#   docker build -f docker/opencr/Dockerfile -t itechuw/opencr .

ARG PNPM_VERSION=12.17.0

FROM node:24-slim AS pnpm
ARG PNPM_VERSION
RUN npm install -g pnpm@$PNPM_VERSION

# The UI bundle is static files, the same for every platform, so it is built natively rather than under emulation.
FROM --platform=$BUILDPLATFORM node:24-slim AS ui
ARG PNPM_VERSION
RUN npm install -g pnpm@$PNPM_VERSION
WORKDIR /src/ui
COPY ui/package.json ui/pnpm-lock.yaml ui/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY ui/ ./
# Writes to ../server/gui (see ui/vite.config.js)
RUN pnpm run build

FROM pnpm AS server-deps
WORKDIR /src/server
COPY server/package.json server/pnpm-lock.yaml server/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

FROM node:24-slim

# Set by BuildKit/buildah to the platform being built (amd64, arm64, ...)
ARG TARGETARCH
ENV DOCKERIZE_VERSION=v0.15.2
ADD https://github.com/jwilder/dockerize/releases/download/$DOCKERIZE_VERSION/dockerize-linux-$TARGETARCH-$DOCKERIZE_VERSION.tar.gz /tmp/dockerize.tar.gz
RUN tar -C /usr/local/bin -xzf /tmp/dockerize.tar.gz && rm /tmp/dockerize.tar.gz

RUN mkdir -p /var/log
WORKDIR /src/server
# The server reads ../resources relative to server/
COPY resources/ /src/resources/
COPY server/ ./
COPY --from=server-deps /src/server/node_modules ./node_modules
COPY --from=ui /src/server/gui ./gui

RUN cp config/config_docker_template.json config/config_docker.json \
    && cp config/config_cicd_template.json config/config_cicd.json

ARG NODE_ENV=docker
ENV NODE_ENV=$NODE_ENV

EXPOSE 3000

ARG DEFAULT_HAPI_FHIR_URL=http://fhir:8080/fhir/metadata
ENV HAPI_FHIR_URL=$DEFAULT_HAPI_FHIR_URL

ENTRYPOINT dockerize -wait-retry-interval 5s -timeout 60s -wait $HAPI_FHIR_URL node lib/app.js

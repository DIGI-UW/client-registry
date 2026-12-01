# OpenSearch with the plugins OpenCR needs: analysis-phonetic and opencr-matching, built from matching-plugin/.
# Build with matching-plugin/ as the context:
#   docker build -f docker/opensearch/Dockerfile matching-plugin
ARG OPENSEARCH_VERSION=2.1.0

FROM eclipse-temurin:21.0.13_9-jdk AS plugin
ARG OPENSEARCH_VERSION
WORKDIR /build
COPY . .
RUN ./gradlew --no-daemon -q :plugin:distributions -Ptargets=opensearch-${OPENSEARCH_VERSION}

FROM opensearchproject/opensearch:${OPENSEARCH_VERSION}
COPY --from=plugin /build/plugin/build/distributions/*.zip /tmp/opencr-matching.zip
RUN bin/opensearch-plugin install --batch analysis-phonetic \
 && bin/opensearch-plugin install --batch file:///tmp/opencr-matching.zip

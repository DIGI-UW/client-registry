# Elasticsearch with the plugins OpenCR needs: analysis-phonetic and opencr-matching, built from matching-plugin/.
# Build with matching-plugin/ as the context:
#   docker build -f docker/elasticsearch/Dockerfile matching-plugin
ARG ELASTICSEARCH_VERSION=7.9.1

# The zip is the same for every platform, so it is built natively rather than under emulation.
FROM --platform=$BUILDPLATFORM eclipse-temurin:21.0.13_9-jdk AS plugin
ARG ELASTICSEARCH_VERSION
# Labels the plugin with this version instead of the one in gradle.properties, e.g. for release builds
ARG PLUGIN_VERSION
WORKDIR /build
COPY . .
RUN ./gradlew --no-daemon -q :plugin:distributions -Ptargets=elasticsearch-${ELASTICSEARCH_VERSION} ${PLUGIN_VERSION:+-Pversion=$PLUGIN_VERSION}

FROM elasticsearch:${ELASTICSEARCH_VERSION}
COPY --from=plugin /build/plugin/build/distributions/*.zip /tmp/opencr-matching.zip
RUN bin/elasticsearch-plugin install --batch analysis-phonetic \
 && bin/elasticsearch-plugin install --batch file:///tmp/opencr-matching.zip

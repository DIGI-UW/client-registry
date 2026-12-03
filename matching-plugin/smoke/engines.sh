#!/usr/bin/env bash
# Installs each built plugin zip into a throwaway container of its engine and checks it there with run.mjs.
#
# Usage: smoke/engines.sh [target...]      e.g. smoke/engines.sh opensearch-3.9.0
# A target is an engine and exact version. Its zip is the one built for that version or, for OpenSearch zips that
# cover a whole minor line, for <engine>-<major.minor>.x, so a range zip can be checked against any of its patch
# releases. With no targets, runs every target in gradle.properties (build them first with ./gradlew distributions).
# Needs docker or podman, node, and curl.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT=$(pwd)
DIST="$ROOT/plugin/build/distributions"
PORT=${SMOKE_PORT:-19300}
RUNTIME=${CONTAINER_RUNTIME:-$(command -v docker >/dev/null 2>&1 && echo docker || echo podman)}

if [ $# -eq 0 ]; then
  set -- $(sed -n 's/^targets=//p' gradle.properties | tr , ' ')
fi

status=0
for target in "$@"; do
  engine=${target%%-*}
  version=${target#*-}
  zip=$(ls "$DIST"/opencr-matching-*-"$target".zip "$DIST"/opencr-matching-*-"${target%.*}".x.zip 2>/dev/null | head -1 || true)
  if [ -z "$zip" ]; then
    echo "== $target: no zip in $DIST"
    status=1
    continue
  fi
  name="opencr-smoke-$target"
  case $engine in
    elasticsearch)
      image="docker.elastic.co/elasticsearch/elasticsearch:$version"
      env=(-e discovery.type=single-node -e xpack.security.enabled=false -e ES_JAVA_OPTS="-Xms512m -Xmx512m")
      install="bin/elasticsearch-plugin install --batch file:///tmp/plugin.zip"
      start="/usr/local/bin/docker-entrypoint.sh eswrapper"
      ;;
    opensearch)
      image="docker.io/opensearchproject/opensearch:$version"
      env=(-e discovery.type=single-node -e DISABLE_SECURITY_PLUGIN=true -e DISABLE_INSTALL_DEMO_CONFIG=true
           -e OPENSEARCH_JAVA_OPTS="-Xms512m -Xmx512m")
      install="bin/opensearch-plugin install --batch file:///tmp/plugin.zip"
      start="./opensearch-docker-entrypoint.sh"
      ;;
  esac

  echo "== $target"
  "$RUNTIME" rm -f "$name" >/dev/null 2>&1 || true
  # bash, not sh: in some images sh is dash, which drops env vars with dots in their names (the engine settings).
  # -UseContainerSupport: the JDK 17 builds before 17.0.5 bundled with ES 7.15-8.4 and OS 2.1-2.3 crash on cgroup v2
  # hosts whose /proc/cgroups has no memory line (JDK-8287073), as on kernels 6.12+ built without CONFIG_MEMCG_V1.
  # JDK_JAVA_OPTIONS, because the engines' launch scripts unset JAVA_TOOL_OPTIONS.
  "$RUNTIME" run -d --name "$name" -p "$PORT:9200" "${env[@]}" -e JDK_JAVA_OPTIONS=-XX:-UseContainerSupport \
    -v "$zip:/tmp/plugin.zip:ro" --entrypoint bash "$image" -c "$install && exec $start" >/dev/null

  ready=
  for _ in $(seq 1 90); do
    if curl -sf "localhost:$PORT/_cat/plugins" 2>/dev/null | grep -q opencr-matching; then ready=1; break; fi
    if [ "$("$RUNTIME" inspect -f '{{.State.Running}}' "$name")" != true ]; then break; fi
    sleep 2
  done
  if [ -z "$ready" ]; then
    echo "   $target did not start with the plugin installed:"
    "$RUNTIME" logs --tail 30 "$name" 2>&1 | sed 's/^/   /'
    status=1
  else
    node smoke/run.mjs "http://localhost:$PORT" 2>&1 | sed 's/^/   /' || status=1
  fi
  "$RUNTIME" rm -f "$name" >/dev/null 2>&1 || true
done
exit $status

#!/usr/bin/env bash
# Publishes the docs of a release tag to gh-pages with mike, as the docs of its major version: 4.0.6 is published as
# version "4", replacing whatever an earlier 4.x release published there. The newest major version with a stable
# release also carries the "latest" alias, which is the site's default.
#
# Tags made before versioned docs have no version selector in their mkdocs.yml, so the tag is built through a
# generated config that inherits the tag's own and adds the selector. That lets old releases be published as-is.
#
# Usage: deploy-docs-release.sh [--push] <tag>
#   --push  push gh-pages to origin; without it, mike only commits to the local gh-pages branch
#
# Run from the root of a clone with all tags fetched, and with mike and the docs' plugins installed.
set -euo pipefail

push=()
if [ "${1:-}" = "--push" ]; then
  push=(--push)
  shift
fi
tag=${1:?usage: deploy-docs-release.sh [--push] <tag>}

if ! [[ "$tag" =~ ^([0-9]+)\.[0-9]+(\.[0-9]+)?(-.+)?$ ]]; then
  echo "'$tag' is not a release tag like 4.0.6" >&2
  exit 1
fi
major=${BASH_REMATCH[1]}
prerelease=${BASH_REMATCH[3]}

if [ -n "$prerelease" ]; then
  echo "$tag is a pre-release; its docs are not published" >&2
  exit 0
fi

# Release tags are a bare major.minor[.patch]; matching-plugin-v* and the like are not releases of the docs
newest_major=$(git tag -l | grep -E '^[0-9]+\.[0-9]+(\.[0-9]+)?$' | sort -V | tail -1 | cut -d. -f1)

aliases=()
if [ "$major" = "$newest_major" ]; then
  aliases=(latest)
fi

src=$(mktemp -d)
trap 'git worktree remove --force "$src"' EXIT
git worktree add --detach "$src" "$tag"

cat > "$src/mkdocs.versioned.yml" <<'EOF'
INHERIT: mkdocs.yml
extra:
  version:
    provider: mike
    default: latest
EOF

# mike commits to gh-pages in the current repository, so it runs here while mkdocs builds from the tag's worktree
mike deploy ${push[@]+"${push[@]}"} --update-aliases --config-file "$src/mkdocs.versioned.yml" \
  --title "$major.x ($tag)" "$major" ${aliases[@]+"${aliases[@]}"}
if [ ${#aliases[@]} -gt 0 ]; then
  mike set-default ${push[@]+"${push[@]}"} latest
fi

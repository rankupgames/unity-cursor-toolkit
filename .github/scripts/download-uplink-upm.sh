#!/usr/bin/env bash
set -euo pipefail

destination="$1"
pinned_asset="${2:-}"
repository='rankupgames/uplink-upm'
package_name='com.rankupgames.uplink-sdk'
stable_version='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
release_ref='latest'
if [[ -n "$pinned_asset" ]]; then
  if [[ ! "$pinned_asset" =~ ^com\.rankupgames\.uplink-sdk-($stable_version)\.tgz$ ]]; then
    echo 'Invalid pinned Uplink SDK asset name.' >&2
    exit 1
  fi
  release_ref="tags/v${BASH_REMATCH[1]}"
fi

release="$(gh api "repos/$repository/releases/$release_ref")"
tag="$(jq -er 'if .draft == false and .prerelease == false then .tag_name else error("Uplink SDK release is not stable") end' <<< "$release")"
if [[ ! "$tag" =~ ^v($stable_version)$ ]]; then
  echo 'Invalid Uplink SDK release tag.' >&2
  exit 1
fi
version="${BASH_REMATCH[1]}"
asset="$package_name-$version.tgz"
test -z "$pinned_asset" || test "$asset" = "$pinned_asset"
digest="$(jq -er --arg name "$asset" '[.assets[] | select(.name == $name)] |
  if length == 1 then .[0].digest else error("Expected one Uplink SDK release asset") end' <<< "$release")"
if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'Missing or invalid Uplink SDK archive digest.' >&2
  exit 1
fi

mkdir -p "$destination"
gh release download "$tag" --repo "$repository" --pattern "$asset" --dir "$destination" >&2
archive="$destination/$asset"
printf '%s  %s\n' "${digest#sha256:}" "$archive" | sha256sum --check >&2
tar -xOzf "$archive" package/package.json | jq -e --arg name "$package_name" --arg version "$version" \
  '.name == $name and .version == $version' >/dev/null
printf '%s\n' "$archive"

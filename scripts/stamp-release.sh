#!/bin/sh
set -eu

file=$1
version=$2
repo_file=$3
repo=${AGH_RELEASE_REPO:-$(cat "$repo_file")}

case "$repo" in
	*[!A-Za-z0-9._/-]*|*/*/*|/*|*/|*/.|*/..|[!A-Za-z0-9]*)
		echo 'AGH_RELEASE_REPO must be a GitHub owner/repo.' >&2; exit 1 ;;
	*/*) ;;
	*) echo 'AGH_RELEASE_REPO must be a GitHub owner/repo.' >&2; exit 1 ;;
esac
sed -i "s|^var releaseRepo = .*;|var releaseRepo = '$repo';|" "$file"
printf '%s\n' "$repo" > "$repo_file"
sed -i "s/^var pluginVersion = 'dev';/var pluginVersion = '$version';/" "$file"

#!/bin/sh
set -eu

file=$1
version=$2
repo=${AGH_RELEASE_REPO:-}

case "$repo" in
	'') ;;
	*[!A-Za-z0-9._/-]*|*/*/*|/*|*/|*/.|*/..|[!A-Za-z0-9]*)
		echo 'AGH_RELEASE_REPO must be a GitHub owner/repo.' >&2; exit 1 ;;
	*/*) sed -i "s|^var releaseRepo = .*;|var releaseRepo = '$repo';|" "$file" ;;
	*) echo 'AGH_RELEASE_REPO must be a GitHub owner/repo.' >&2; exit 1 ;;
esac
sed -i "s/^var pluginVersion = 'dev';/var pluginVersion = '$version';/" "$file"

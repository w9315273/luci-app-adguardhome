#!/bin/sh

umask 077
runtime=/var/run/AdGuardHome-plugin-update
repo_file=/usr/share/AdGuardHome/release-repo
core_lock=/var/lock/AdGuardHome-update.lock
main=luci-app-adguardhome-tk
translation=luci-i18n-adguardhome-tk-zh-cn
work=$runtime/job

valid_tag() {
	case "$1" in ''|*[!v0-9.-]*) return 1 ;; esac
	printf '%s\n' "$1" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+-[0-9]+$'
}

installed_version() {
	local result
	result=$(apk --no-network query --from installed --match name --fields version "$1" 2>/dev/null) || return 1
	case "$result" in
		'') return 0 ;;
		'Version: '*) printf '%s\n' "${result#Version: }" ;;
		*) return 1 ;;
	esac
}

write_state() {
	printf '%s %s %s\n' "$1" "$tag" "${2:-}" >"$runtime/state.new" &&
		mv -f "$runtime/state.new" "$runtime/state"
}

read_state() {
	phase=idle tag='' reason=''
	if [ -f "$runtime/state" ]; then
		read -r phase tag reason <"$runtime/state"
	fi
}

show_status() {
	local supported=false installed='' version
	read_state
	case "$phase" in
		downloading|verifying|installing)
			# 先取得锁再重读, 防止把刚完成的任务误报为中断.
			exec 9>"$runtime/lock" || return 1
			if flock -n 9; then
				read_state
				case "$phase" in
					downloading|verifying|installing)
						phase=failure reason=interrupted
						write_state "$phase" "$reason"
						rm -rf "$work"
						;;
				esac
			fi
			;;
	esac
	# 先读任务再查包, 保证成功状态对应安装事务结束后的版本.
	if command -v apk >/dev/null; then
		supported=true
		version=$(installed_version "$main") || return 1
		if [ -n "$version" ]; then
			installed="v${version%-r*}-${version##*-r}"
			valid_tag "$installed" || installed=''
		fi
	fi
	printf '{"state":"%s","target":"%s","reason":"%s","installed":"%s","supported":%s}\n' \
		"$phase" "$tag" "$reason" "$installed" "$supported"
}

fail() {
	reason=$1
	exit 1
}

download_asset() {
	local pkg="$1" name file selector digest asset_id
	name="$pkg-$wanted.apk"
	file="$work/$name"
	selector="@.assets[@.name=\"$name\"]"
	[ "$(jsonfilter -i "$work/release.json" -e "$selector.name")" = "$name" ] || fail asset_missing
	digest=$(jsonfilter -i "$work/release.json" -e "$selector.digest") || fail digest_missing
	case "$digest" in sha256:*) digest=${digest#sha256:} ;; *) fail digest_missing ;; esac
	[ "${#digest}" = 64 ] || fail digest_missing
	case "$digest" in *[!0-9a-f]*) fail digest_missing ;; esac
	printf '%s\n' "$digest" >"$file.sha256" || fail internal_error
	asset_id=$(jsonfilter -i "$work/release.json" -e "$selector.id") || asset_id=''
	case "$asset_id" in ''|*[!0-9]*) asset_id='' ;; esac
	if [ -z "$asset_id" ] || ! uclient-fetch -T 20 --header='Accept: application/octet-stream' \
		-O "$file" "https://api.github.com/repos/$repo/releases/assets/$asset_id"; then
		uclient-fetch -T 20 -O "$file" "https://github.com/$repo/releases/download/$tag/$name" || fail download_failed
	fi
}

verify_asset() {
	local pkg="$1" file="$work/$1-$wanted.apk" sum
	sum=$(sha256sum "$file") || fail checksum_failed
	[ "${sum%% *}" = "$(cat "$file.sha256")" ] || fail checksum_failed
	# 同时确认包内声明, 防止发布附件误用了另一个软件包的文件名.
	apk adbdump --format json "$file" >"$work/package.json" || fail version_mismatch
	[ "$(jsonfilter -i "$work/package.json" -e '@.info.name')" = "$pkg" ] &&
		[ "$(jsonfilter -i "$work/package.json" -e '@.info.version')" = "$wanted" ] || fail version_mismatch
}

run_update() {
	local reason=internal_error
	trap 'if [ -n "$reason" ]; then write_state failure "$reason"; fi; rm -rf "$work"' EXIT
	trap 'exit 1' HUP INT TERM
	set -e
	rm -rf "$work"
	mkdir "$work"
	uclient-fetch -T 20 -O "$work/release.json" "https://api.github.com/repos/$repo/releases/tags/$tag" || fail download_failed
	[ "$(jsonfilter -i "$work/release.json" -e '@.tag_name')" = "$tag" ] &&
		[ "$(jsonfilter -i "$work/release.json" -e '@.draft')" = false ] &&
		[ "$(jsonfilter -i "$work/release.json" -e '@.prerelease')" = false ] || fail asset_missing
	download_asset "$main"
	if [ -n "$old_translation" ]; then download_asset "$translation"; fi
	write_state verifying
	verify_asset "$main"
	set -- "$work/$main-$wanted.apk"
	if [ -n "$old_translation" ]; then
		verify_asset "$translation"
		set -- "$@" "$work/$translation-$wanted.apk"
	fi
	current_main=$(installed_version "$main") && current_translation=$(installed_version "$translation") || fail package_changed
	[ "$current_main" = "$old_main" ] && [ "$current_translation" = "$old_translation" ] || fail package_changed
	write_state installing
	# 安装脚本可能重载服务, 不把任务锁传入持久运行的子进程.
	apk add --allow-untrusted "$@" 8>&- 9>&- || fail install_failed
	[ "$(installed_version "$main")" = "$wanted" ] || fail version_mismatch
	if [ -n "$old_translation" ]; then
		[ "$(installed_version "$translation")" = "$wanted" ] || fail version_mismatch
	fi
	write_state success
	reason=''
	exit 0
}

start_update() {
	tag=$1
	valid_tag "$tag" || return 6
	command -v apk >/dev/null || return 3
	mkdir -p "$runtime" || return 1
	exec 9>"$runtime/lock" || return 1
	flock -n 9 || return 2
	exec 8>"$core_lock" || return 1
	flock -n 8 || return 2
	old_main=$(installed_version "$main") || return 1
	[ -n "$old_main" ] || return 4
	old_translation=$(installed_version "$translation") || return 1
	wanted=${tag#v}
	wanted="${wanted%-*}-r${wanted##*-}"
	[ "$(apk version -t "$old_main" "$wanted")" = '<' ] || return 5
	repo=$(cat "$repo_file") || return 1
	case "$repo" in ''|*[!a-zA-Z0-9._/-]*|*/*/*|/*|*/|*/.|*/..) return 1 ;; */*) ;; *) return 1 ;; esac
	write_state downloading || return 1
	# 子 shell 继承两把锁及已解析的函数, 软件包替换脚本文件后也能完成收尾.
	(exec </dev/null >/dev/null 2>&1; run_update) &
}

case "$1" in
	status) show_status ;;
	start) start_update "$2" ;;
	*) exit 1 ;;
esac

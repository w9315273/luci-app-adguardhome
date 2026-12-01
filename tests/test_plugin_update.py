"""在临时目录模拟发布附件和已安装的软件包, 验证插件自升级."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / 'root/usr/share/AdGuardHome/update_plugin.sh'
MAIN = 'luci-app-adguardhome-tk'
LANG = 'luci-i18n-adguardhome-tk-zh-cn'
REPO = 'packager/agh-fork'
TAG = 'v2.7.1-2'
VERSION = '2.7.1-r2'
PREVIOUS = '2.7.1-r1'


class PluginUpdateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='agh-plugin-update-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.db = self.root / 'installed'
        self.db.mkdir()
        (self.db / MAIN).write_text(PREVIOUS)
        (self.root / 'assets').mkdir()
        (self.root / 'repo').write_text(REPO + '\n')
        self.env = dict(os.environ, TEST_DIR=temp.name, PATH=f'{self.bin}:/usr/bin:/bin')
        source = WORKER.read_text().replace('/var/run/AdGuardHome-plugin-update', f'{temp.name}/state')
        source = source.replace('/usr/share/AdGuardHome/release-repo', f'{temp.name}/repo')
        source = source.replace('/var/lock/AdGuardHome-update.lock', f'{temp.name}/core.lock')
        self.script = self.executable('worker', source)
        self.executable('uclient-fetch', '''#!/bin/sh
while [ "$#" -gt 1 ]; do
    case "$1" in
        -q) shift ;;
        -T) shift 2 ;;
        -O) dest=$2; shift 2 ;;
        --header=*) header=${1#--header=}; shift ;;
        *) exit 2 ;;
    esac
done
printf '%s\\n' "$1" >> "$TEST_DIR/requests"
case "$1" in
    https://api.github.com/repos/packager/agh-fork/releases/tags/v2.7.1-2)
        if [ -f "$TEST_DIR/hold" ]; then
            touch "$TEST_DIR/waiting"
            i=0
            while [ -f "$TEST_DIR/hold" ] && [ "$i" -lt 500 ]; do sleep 0.02; i=$((i+1)); done
        fi
        src="$TEST_DIR/release.json" ;;
    https://api.github.com/repos/packager/agh-fork/releases/assets/*)
        [ "$header" = 'Accept: application/octet-stream' ] || exit 3
        [ ! -f "$TEST_DIR/fail-api" ] || exit 4
        src="$TEST_DIR/assets/${1##*/}" ;;
    https://github.com/packager/agh-fork/releases/download/v2.7.1-2/*)
        [ ! -f "$TEST_DIR/fail-direct" ] || exit 4
        src="$TEST_DIR/assets/${1##*/}" ;;
    *) exit 2 ;;
esac
if [ "$dest" = - ]; then cat "$src"; else cp "$src" "$dest"; fi
''')
        self.executable('jsonfilter', '''#!/usr/bin/env python3
import json, re, sys
args = sys.argv[1:]
data = json.load(open(args[args.index('-i')+1]) if '-i' in args else sys.stdin)
expr = args[args.index('-e')+1]
m = re.fullmatch(r'@\\.assets\\[@\\.name="([^"]+)"\\]\\.(\\w+)', expr)
if m:
    selected = [item[m[2]] for item in data['assets'] if item['name'] == m[1] and m[2] in item]
else:
    try:
        value = data
        for field in expr.removeprefix('@.').split('.'):
            value = value[field]
        selected = [value]
    except KeyError:
        selected = []
for value in selected:
    print(json.dumps(value) if isinstance(value, bool) else value)
sys.exit(0 if selected else 1)
''')
        self.executable('apk', MOCK_APK)
        self.release = dict(tag_name=TAG, draft=False, prerelease=False, assets=[])
        for number, package in enumerate([MAIN, LANG], start=101):
            name = f'{package}-{VERSION}.apk'
            data = name.encode()
            for filename in (name, str(number)):
                (self.root / 'assets' / filename).write_bytes(data)
            self.release['assets'].append(dict(name=name, id=number,
                digest='sha256:' + hashlib.sha256(data).hexdigest(),
                browser_download_url=f'https://github.com/{REPO}/releases/download/{TAG}/{name}'))
        self.publish()

    def executable(self, name, source):
        path = self.bin / name
        path.write_text(source)
        path.chmod(0o755)
        return path

    def publish(self):
        (self.root / 'release.json').write_text(json.dumps(self.release))

    def command(self, *args):
        return subprocess.run(['sh', self.script, *args], env=self.env, capture_output=True,
                              text=True, timeout=6)

    def status(self):
        result = self.command('status')
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def start(self, tag=TAG, code=0):
        result = self.command('start', tag)
        self.assertEqual(result.returncode, code, (result.stdout, result.stderr))

    def finished(self, expected='success', reason=None):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            result = self.status()
            if result['state'] in ('failure', 'success'):
                self.assertEqual((result['state'], result['target']), (expected, TAG), result)
                if reason:
                    self.assertEqual(result['reason'], reason, result)
                return result
            time.sleep(0.02)
        self.fail(f'未收到升级结果: {result}')

    def test_install_scope_and_download_fallback(self):
        """只升级现有主包和已安装的中文包, 跟随构建仓库和目标标签."""
        for translated in (False, True):
            with self.subTest(translated=translated):
                (self.db / MAIN).write_text(PREVIOUS)
                if translated:
                    (self.db / LANG).write_text(PREVIOUS)
                    (self.root / 'fail-api').touch()
                self.start()
                self.assertEqual(self.finished()['installed'], TAG)
                names = (self.root / 'transaction').read_text().splitlines()
                self.assertEqual(sorted(names), sorted([MAIN, LANG] if translated else [MAIN]))
                if translated:
                    self.assertEqual((self.db / LANG).read_text(), VERSION)
                else:
                    self.assertFalse((self.db / LANG).exists())
                    self.assertNotIn('/assets/102', (self.root / 'requests').read_text())
        requests = (self.root / 'requests').read_text()
        self.assertNotIn('/latest', requests)
        self.assertIn(f'/releases/download/{TAG}/{MAIN}-{VERSION}.apk', requests)

    def test_rejects_targets_and_unmanaged_install(self):
        """拒绝无效目标, 同版, 降级及只有旧包的来源."""
        self.start('v2.7', code=6)
        self.start('v2.7.1-1', code=5)
        self.start('v2.6.9-99', code=5)
        (self.db / MAIN).unlink()
        (self.db / 'luci-app-adguardhome').write_text(PREVIOUS)
        self.start(code=4)
        self.assertFalse((self.root / 'requests').exists())

    def test_incomplete_or_damaged_assets_never_install(self):
        """归档不完整, 缺少摘要, 摘要错误或下载失败时保持安装记录."""
        (self.db / LANG).write_text(PREVIOUS)
        lang = self.release['assets'].pop()
        self.publish()
        self.start()
        self.finished('failure', 'asset_missing')
        self.release['assets'].append(lang)
        digest = lang.pop('digest')
        self.publish()
        self.start()
        self.finished('failure', 'digest_missing')
        lang['digest'] = 'sha256:' + '0' * 64
        self.publish()
        self.start()
        self.finished('failure', 'checksum_failed')
        lang['digest'] = digest
        self.publish()
        (self.root / 'fail-api').touch()
        (self.root / 'fail-direct').touch()
        self.start()
        self.finished('failure', 'download_failed')
        self.assertFalse((self.root / 'transaction').exists())
        self.assertEqual((self.db / MAIN).read_text(), PREVIOUS)

    def test_rejects_different_asset_identity(self):
        """防止标签不符或摘要有效但内部包名错误的附件参与更新."""
        self.release['tag_name'] = 'v2.8.0-1'
        self.publish()
        self.start()
        self.finished('failure')
        self.release['tag_name'] = TAG
        self.publish()
        (self.root / 'wrong-name').touch()
        self.start()
        self.finished('failure', 'version_mismatch')
        self.assertFalse((self.root / 'transaction').exists())

    def test_busy_and_actual_installed_version(self):
        """后台升级持锁, apk 返回后再次检查真实已安装版本."""
        with (self.root / 'core.lock').open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.start(code=2)
        self.assertFalse((self.root / 'requests').exists())
        (self.root / 'hold').touch()
        (self.root / 'unchanged').touch()
        self.start()
        try:
            deadline = time.monotonic() + 6
            while not (self.root / 'waiting').exists():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.02)
            self.start(code=2)
        finally:
            (self.root / 'hold').unlink()
        self.finished('failure', 'version_mismatch')


MOCK_APK = '''#!/bin/sh
case "$1" in
    --no-network)
        shift
        [ "$1 $2 $3 $4 $5 $6 $7" = 'query --from installed --match name --fields version' ] || exit 2
        if [ -f "$TEST_DIR/installed/$8" ]; then printf 'Version: %s\\n' "$(cat "$TEST_DIR/installed/$8")"; fi ;;
    version)
        [ "$2" = -t ] || exit 2
        if [ "$3" = "$4" ]; then echo '='
        elif [ "$(printf '%s\\n%s\\n' "$3" "$4" | sort -V | head -n 1)" = "$3" ]; then echo '<'
        else echo '>'; fi ;;
    adbdump)
        [ "$2 $3" = '--format json' ] || exit 2
        name=$(cat "$4") || exit 2
        name=${name%-2.7.1-r2.apk}
        [ ! -f "$TEST_DIR/wrong-name" ] || name=another-package
        printf '{"info":{"name":"%s","version":"2.7.1-r2"}}' "$name" ;;
    add)
        shift
        [ "$1" = --allow-untrusted ] || exit 2
        shift
        : > "$TEST_DIR/transaction"
        for file in "$@"; do
            name=$(cat "$file") || exit 2
            [ "${file##*/}" = "$name" ] || exit 2
            case "$name" in
                luci-app-adguardhome-tk-2.7.1-r2.apk|luci-i18n-adguardhome-tk-zh-cn-2.7.1-r2.apk) ;;
                *) exit 2 ;;
            esac
            name=${name%-2.7.1-r2.apk}
            echo "$name" >> "$TEST_DIR/transaction"
            [ -f "$TEST_DIR/unchanged" ] || printf %s 2.7.1-r2 > "$TEST_DIR/installed/$name"
        done ;;
    *) exit 2 ;;
esac
'''

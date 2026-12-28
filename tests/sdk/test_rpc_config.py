"""用 OpenWrt 的 ucode 加载实际 RPC 模块, 所有状态和配置均重定向到临时目录."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = (ROOT / 'root/usr/share/rpcd/ucode/luci.adguardhome').read_text()


def ucode_command():
    if os.environ.get('UCODE'):
        return [os.environ['UCODE']]
    # 直接复用与构建机架构相同的 SDK 目标运行时, 不往宿主机安装 ucode 模块.
    staging = Path(os.environ['SDK_DIR']) / 'staging_dir'
    root = next(staging.glob(f'target-{os.uname().machine}_*/root-*/usr/bin/ucode')).parents[2]
    return [root / 'lib/libc.so', '--library-path', f'{root}/lib:{root}/usr/lib',
            root / 'usr/bin/ucode', '-L', f'{root}/usr/lib/ucode/*.so']


with tempfile.TemporaryDirectory() as directory:
    tmp = Path(directory)
    command = ucode_command()
    work = tmp / "router's work"
    config = work / 'active config.yaml'
    core = tmp / 'core'
    link = tmp / 'core link'
    link.symlink_to(core)
    (tmp / 'config').mkdir()
    (tmp / 'save').mkdir()
    (tmp / 'config/AdGuardHome').write_text(f'''config AdGuardHome 'AdGuardHome'
    option workdir "{work}"
    option configpath "{config.name}"
    option binpath "{link}"
''')
    core.write_text(f'''#!/bin/sh
if [ "$1" = --version ]; then echo "AdGuard Home, version v1.0.0"; exit; fi
[ "$1" = --check-config ] && [ "$5" = "{work}" ] && [ "$7" = /dev/null ] || exit 1
case "$(cat "$3")" in
    invalid) exit 1 ;;
    race) echo 'external edit' > "{config}" ;;
esac
echo 'migrated by check-config' > "$3"
''')
    core.chmod(0o755)
    (tmp / 'template').write_text('password: old\n')
    module = tmp / 'rpc.uc'
    module.write_text(SOURCE.replace('cursor()', f"cursor('{tmp}/config', '{tmp}/save')")
                      .replace('/usr/share/AdGuardHome/AdGuardHome_template.yaml', str(tmp / 'template'))
                      .replace('/var/lock/', directory + '/').replace('/var/run/', directory + '/')
                      .replace('/tmp/AdGuardHome', directory + '/AdGuardHome')
                      .replace('/usr/bin/apk', str(tmp / 'apk')).replace('/bin/opkg', str(tmp / 'opkg'))
                      .replace('/etc/init.d/AdGuardHome', '/bin/true'))

    def call(method, **args):
        request = json.dumps(dict(module=str(module), method=method, args=args))
        script = 'const rpc = loadfile(module)()["luci.adguardhome"]; print(sprintf("%J", rpc[method].call({args:args})));'
        return json.loads(subprocess.check_output([*command, '-D', request, '-e', script], timeout=10))

    def save(snapshot, text):
        return call('setManualConfig', content=text, revision=snapshot['revision'])

    initial = call('getManualConfig')
    assert initial['source'] == 'template'
    assert save(initial, initial['content'])['saved']
    assert call('getCoreInfo')['config_exists'] and call('getBackupHistory')['config_exists']
    original = call('getManualConfig')
    assert original['content'] == 'password: old\n'
    assert save(initial, 'stale')['reason'] == 'conflict'
    previous = config.stat()
    config.write_text('password: new\n')
    os.utime(config, (previous.st_atime, previous.st_mtime))
    assert save(original, 'stale')['reason'] == 'conflict'
    assert call('changeWebPassword', revision=original['revision'], hash='bad')['reason'] == 'conflict'
    latest = call('getManualConfig')
    assert save(latest, 'invalid')['reason'] == 'validation_failed'
    assert config.read_text() == 'password: new\n'
    assert save(latest, 'race')['reason'] == 'conflict'
    assert config.read_text() == 'external edit\n'
    assert list(work.iterdir()) == [config]

    # 包管理器仅登记了链接目标. opkg 对无匹配的查询也返回 0.
    for name, query in [('apk', f'test "$3" = "{core}"'), ('opkg', f'if [ "$2" = "{core}" ]; then echo "adguardhome - 1.0"; fi')]:
        manager = tmp / name
        manager.write_text(f'#!/bin/sh\n{query}\n')
        manager.chmod(0o755)
        assert 'package_manager' not in call('getCoreInfo')
        assert call('getCoreInfo', package_manager=True)['package_manager'] == name
        manager.write_text('#!/bin/sh\nexit ' + ('1' if name == 'apk' else '0') + '\n')
        assert not call('getCoreInfo', package_manager=True).get('package_manager')
        manager.unlink()

    state = tmp / 'AdGuardHome-update.state'
    info = tmp / 'AdGuardHome-update.state.info'
    with (tmp / 'AdGuardHome-update.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert save(call('getManualConfig'), 'busy')['reason'] == 'busy'
        state.write_text('running\n')
        info.write_text('running downloading aBc123 100\n')
        archive = tmp / 'AdGuardHome-update.aBc123/core.tar.gz'
        archive.parent.mkdir()
        archive.write_bytes(b'x' * 65)
        result = call('getCoreUpdate')
        assert result['phase'] == 'downloading' and result['downloaded'] == 65 and result['total'] == 100
    assert call('getCoreUpdate')['state'] == 'failure'
    state.write_text('restore_failed\n')
    info.write_text('restore_failed restore_pair prune_auto\n')
    (tmp / 'AdGuardHome_update.log').write_text('YAML configuration validation failed.\n')
    result = call('getBackupHistory')
    assert result['reason'] == 'restore_pair' and result['warnings'] == ['prune_auto']

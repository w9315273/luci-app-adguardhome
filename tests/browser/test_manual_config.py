"""用两个独立的 CodeMirror 编辑器验证改密同步, 过期保存和未保存草稿保护."""
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

RESOURCES = Path(__file__).resolve().parents[2] / 'root/www/luci-static/resources'

with sync_playwright() as runtime:
    browser = runtime.chromium.launch()
    page = browser.new_page()
    page.add_style_tag(path=RESOURCES / 'codemirror/lib/codemirror.css')
    page.add_script_tag(path=RESOURCES / 'codemirror/lib/codemirror.js')
    page.add_script_tag(path=RESOURCES / 'codemirror/mode/yaml/yaml.js')
    page.evaluate(r'''async source => {
        function E(tag, attrs, children) {
            const el = document.createElement(tag);
            for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
            if (children != null) el.append(...[children].flat());
            return el;
        }
        window.disk = {content:'password: old\n', template:'password: template\n', source:'current', revision:'1'};
        window.writes = [];
        window.TwinBcrypt = {hashSync: () => 'new'};
        const rpc = {declare: spec => async (...args) => {
            if (spec.method === 'getManualConfig') {
                if (window.failRead) throw new Error();
                return {...disk};
            }
            const data = Object.fromEntries(spec.params.map((key, i) => [key, args[i]]));
            writes.push(data);
            if (data.revision !== disk.revision) return {reason:'conflict'};
            if (window.hold) await hold;
            disk.revision = String(+disk.revision + 1);
            if (spec.method === 'changeWebPassword') {
                disk.content = 'password: ' + data.hash + '\n';
                return {changed:true};
            }
            disk.content = data.content + '# on disk\n';
            return {saved:true, validated:true};
        }};
        const view = new Function('view', 'rpc', 'status', 'L', 'E', '_', source)(
            {extend: x => x}, rpc, {render: () => ({node:E('header'), refresh(){}})},
            {resource: () => 'data:text/css,', hasViewPermission: () => true}, E, x => x);
        for (let i = 0; i < 2; i++)
            document.body.append(view.render(await view.load()));
        window.editor = i => document.querySelectorAll('.CodeMirror')[i].CodeMirror;
    }''', (RESOURCES / 'view/adguardhome/manual.js').read_text())
    cards = page.locator('.agh-manual-card')
    first, second = cards.nth(0), cards.nth(1)
    password = first.locator('input[type=password]')
    change = first.get_by_role('button', name='Change password')
    save = first.get_by_role('button', name='Save & Apply')
    password.fill('test')
    page.evaluate('window.hold = new Promise(resolve => window.resume = resolve); void 0')
    change.click()
    expect(save).to_be_disabled()
    expect(first.get_by_role('button', name='Reload Config')).to_be_disabled()
    assert page.evaluate("editor(0).getOption('readOnly')")
    page.evaluate('resume()')
    expect(first).to_contain_text('Password changed')
    expect(save).to_be_enabled()
    assert page.evaluate('editor(0).getValue()') == 'password: new\n'
    page.evaluate('editor(0).undo()')
    save.click()
    expect(first).to_contain_text('Saved')
    assert page.evaluate('writes[1]') == {'content': 'password: new\n', 'revision': '2'}
    assert page.evaluate('editor(0).getValue()') == 'password: new\n# on disk\n'

    page.evaluate("editor(1).setValue('password: old\\n# draft\\n')")
    second.get_by_role('button', name='Save & Apply').click()
    expect(second).to_contain_text('Config changed on disk')
    assert page.evaluate('editor(1).getValue()') == 'password: old\n# draft\n'
    assert page.evaluate('disk.content') == 'password: new\n# on disk\n'
    page.once('dialog', lambda dialog: dialog.dismiss())
    second.get_by_role('button', name='Use template').click()
    assert 'draft' in page.evaluate('editor(1).getValue()')
    page.once('dialog', lambda dialog: dialog.accept())
    second.get_by_role('button', name='Reload Config').click()
    assert page.evaluate('editor(1).getValue()') == page.evaluate('disk.content')

    first.get_by_role('button', name='Use template').click()
    password.fill('another')
    change.click()
    expect(first).to_contain_text('Save or reload your YAML changes')
    assert page.evaluate('writes.length') == 3
    assert page.evaluate('editor(0).getValue()') == 'password: template\n'
    page.once('dialog', lambda dialog: dialog.accept())
    first.get_by_role('button', name='Reload Config').click()
    page.evaluate('window.failRead = true')
    change.click()
    expect(first).to_contain_text('Unable to read config')
    expect(save).to_be_disabled()
    expect(change).to_be_disabled()
    page.evaluate('window.failRead = false')
    first.get_by_role('button', name='Reload Config').click()
    expect(save).to_be_enabled()
    browser.close()

const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const test = require('node:test');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'root/www/luci-static/resources/view/adguardhome/status.js'), 'utf8');
let now = 10000;
const storage = new Map();
let info = { mode: 'dnsmasq-upstream', enabled: true, applied_mode: 'dnsmasq-upstream', applied_enabled: true, redirected: true, busy: false, binpath: '/core' };
let running = true, fail = false, held = null, requests = 0;
function harness(translate = text => text) {
 const nodes = [], polls = [];
 const module = new Function('baseclass', 'rpc', 'poll', 'E', '_', 'sessionStorage', 'L', source)(
  { extend: x => x },
  { declare: spec => () => {
    if (spec.method === 'getCoreInfo') return Promise.resolve({ core_exists: true, config_exists: true, version: 'test' });
    if (spec.method === 'getRedirectStatus') {
     requests++;
     return held || (fail ? Promise.reject(Error('offline')) : Promise.resolve({ ...info }));
    }
    return Promise.resolve({ AdGuardHome: { instances: { instance1: { running, command: ['/core'] } } } });
  } },
  { add: (fn, interval) => polls.push({ fn, interval }) },
  (tag, attrs, children) => { const n = { ...attrs, style: {}, textContent: children }; nodes.push(n); return n; },
  translate,
  { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  { url: (...parts) => '/cgi-bin/luci/' + parts.join('/') }
 );
 return { page: module.render(), nodes, polls, redirect: () => nodes[2].textContent };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function noticePage(storage, fetch, clock, lang = 'en') {
 const timers = new Map(), nodes = [], events = new EventTarget(), methods = [];
 let modal;
 const element = (tag, attrs, children) => {
  const classes = new Set();
  const node = { tag, attrs, children, textContent: children, isConnected: true, style: {}, classes,
   classList: { toggle: (c, on) => on ? classes.add(c) : classes.delete(c), remove: c => classes.delete(c) },
   appendChild(child) { this.children.push(child); } };
  nodes.push(node);
  return node;
 };
 const makePage = new Function('baseclass', 'rpc', 'poll', 'E', '_', 'sessionStorage', 'localStorage',
  'L', 'window', 'document', 'ui', 'fetch', 'Date', 'setTimeout', 'clearTimeout',
  source.replace("var pluginVersion = 'dev';", "var pluginVersion = 'v2.7.0-2';"));
 const view = makePage({ extend: x => x }, { declare(spec) {
  methods.push(spec.method);
  if (spec.method === 'getPluginUpdate')
   return async () => ({ state: 'idle', supported: true, installed: 'v2.7.0-2' });
  return async () => ({});
 } }, { add() {}, remove() {} }, element, x => x, new Map(), storage, { hasViewPermission: () => true }, events, { documentElement: { lang } },
  { showModal(title, body) { modal = body; }, hideModal() { modal = null; } }, fetch, clock,
  (fn, ms) => { const id = Symbol(); timers.set(id, { fn, at: clock.now() + ms }); return id; },
  id => timers.delete(id));
 view.render();
 return { get badge() { return nodes.find(n => n.attrs.class === 'agh-release-badge'); },
  get modal() { return modal; }, methods,
  wake() { for (const [id, t] of timers) if (t.at <= clock.now()) { timers.delete(id); t.fn(); } },
  storageEvent(key, newValue) { events.dispatchEvent(Object.assign(new Event('storage'), { key, newValue })); }
 };
}

test('跨页共享新版和已读标记, 弹窗提供对应语言的摘要和更新操作', async () => {
 let now = 0, requests = 0, finish;
 const clock = { now: () => now }, entries = new Map();
 const storage = { getItem: k => entries.get(k), setItem: (k, v) => entries.set(k, v) };
 const fetch = () => { requests++; return new Promise(resolve => { finish = resolve; }); };
 const first = noticePage(storage, fetch, clock, 'zh-Hans');
 const second = noticePage(storage, fetch, clock, 'ko');
 await flush();
 assert.equal(requests, 1);
 assert.equal(first.badge.style.display, 'none');
 assert.equal(second.badge.style.display, 'none');

 const body = '> [!IMPORTANT]\n> 中文摘要\n\n> [!IMPORTANT]\n> English summary';
 const release = { tag_name: 'v2.8.0-1', body };
 finish({ ok: true, json: async () => release });
 await flush();
 const releaseKey = Array.from(entries.keys())[0];
 second.storageEvent(releaseKey, entries.get(releaseKey));
 await flush();
 assert.equal(requests, 1);
 for (const page of [first, second]) {
  assert.equal(page.badge.style.display, 'inline-flex');
  assert.equal(page.badge.classes.has('agh-unread'), true);
 }
 first.badge.attrs.click();
 assert.equal(first.modal[1].textContent, '中文摘要');
 const seenKey = Array.from(entries.keys()).find(k => k.includes('seenRelease'));
 second.storageEvent(seenKey, entries.get(seenKey));
 assert.equal(second.badge.classes.has('agh-unread'), false);
 second.badge.attrs.click();
 assert.equal(second.modal[1].textContent, 'English summary');
 const actions = second.modal[3].children;
 assert.deepEqual(actions.map(n => n.children), ['View release notes', 'Cancel', 'Update']);
 assert.equal(actions[0].attrs.href, 'https://github.com/w9315273/luci-app-adguardhome/releases/tag/v2.8.0-1');
 actions[1].attrs.click();
 assert.equal(second.modal, null);
 assert.deepEqual(second.methods, ['getCoreInfo', 'list', 'getRedirectStatus', 'getPluginUpdate', 'startPluginUpdate']);

 now = 3600000;
 second.wake();
 assert.equal(requests, 2);
 finish({ ok: true, json: async () => ({ tag_name: 'v2.7.0-2' }) });
 await flush();
 assert.equal(second.badge.style.display, 'none');
});

test('中断后按剩余冷却时间重试, 禁用浏览器存储时也限制请求频率', async () => {
 const entries = new Map();
 for (const blocked of [false, true]) {
  let now = 0, requests = 0;
  const storage = { getItem: k => { if (blocked) throw Error('disabled'); return entries.get(k); },
   setItem: (k, v) => { if (blocked) throw Error('disabled'); entries.set(k, v); } };
  const fetch = async () => {
   if (++requests === 1) throw Error('offline');
   return { ok: true, json: async () => ({ tag_name: 'v2.8.0-1' }) };
  };
  let page = noticePage(storage, fetch, { now: () => now });
  await flush();
  now = 1000;
  if (!blocked) page = noticePage(storage, fetch, { now: () => now });
  await flush();
  now = 299999; page.wake(); await flush();
  assert.equal(requests, 1);
  now++; page.wake(); await flush();
  assert.equal(requests, 2);
  assert.equal(page.badge.style.display, 'inline-flex');
  now += 3599999; page.wake(); await flush();
  assert.equal(requests, 2);
 }
});

test('插件自升级限制, 失败重试, 切页恢复以及 rpcd 重载后确认安装', async () => {
 const release = { tag: 'v3.0.0-1' };
 const status = { state: 'idle', target: '', reason: '', supported: true, installed: 'v2.7.0-3' };
 const session = new Map(), starts = [], clock = { now: () => time };
 let writable = true, offline = false, reloads = 0, time = 10000, packages = [], packageChecks = 0;
 const rpc = { declare: spec => spec.method === 'startPluginUpdate' ? async tag => {
  starts.push(tag);
  Object.assign(status, { state: 'downloading', target: tag, reason: '' });
  return { started: true };
 } : async () => {
  if (offline) throw Error('rpcd unavailable');
  return { ...status };
 } };
 function loadPage() {
  const polls = new Set(), nodes = [];
  const element = (tag, attrs, text) => {
   const node = { ...attrs, textContent: text, isConnected: true };
   nodes.push(node);
   return node;
  };
  const open = new Function('rpc', 'E', 'L', 'document', 'window', '_', 'ui', 'poll', 'sessionStorage', 'Date', 'fs',
   source.slice(0, source.indexOf('return baseclass.extend({')) + 'return showPluginUpdate;')(
   rpc, element, { hasViewPermission: () => writable }, { documentElement: { lang: 'en' } },
   { location: { reload: () => reloads++ } }, text => text, { showModal() {}, hideModal() {} },
   { add: fn => polls.add(fn), remove: fn => polls.delete(fn) },
   { setItem: (key, value) => session.set(key, value), removeItem: key => session.delete(key) }, clock,
   { exec_direct: async (path, args, format) => {
    assert.equal(path, '/usr/libexec/package-manager-call'); assert.deepEqual(args, ['list-installed']);
    assert.equal(format, 'json'); packageChecks++; return packages;
   } });
  return { open: resume => open(release, resume), tick: () => Promise.all(Array.from(polls, fn => fn())),
   get update() { return nodes.findLast(n => n.class === 'btn cbi-button-action'); },
   get close() { return nodes.findLast(n => n.class === 'btn'); },
   get feedback() { return nodes.findLast(n => n.role === 'status').textContent; }, polls };
 }
 let h = loadPage();
 for (const [supported, installed, permission] of [[false, '', true], [true, '', true], [true, 'v2.7.0-3', false],
   [true, release.tag, true]]) {
  Object.assign(status, { supported, installed }); writable = permission;
  h.open(false); await flush(); assert.equal(h.update.disabled, true); assert.equal(h.polls.size, 0);
  await h.update.click(); assert.equal(starts.length, 0); h.close.click();
 }
 Object.assign(status, { supported: true, installed: 'v2.7.0-3' }); writable = true;
 h.open(false); await flush(); assert.equal(h.update.disabled, false);
 await Promise.all([h.update.click(), h.update.click()]);
 assert.deepEqual(starts, [release.tag]); assert.equal(h.update.disabled, true);
 assert.match(h.feedback, /Downloading/); assert.equal(session.size, 1);
 Object.assign(status, { state: 'failure', reason: 'download_failed' });
 await h.tick(); assert.match(h.feedback, /router could not download/); assert.equal(h.update.textContent, 'Retry');
 await h.update.click(); assert.deepEqual(starts, [release.tag, release.tag]);
 h.close.click(); assert.equal(session.size, 1);
 h = loadPage(); h.open(true); await flush(); offline = true;
 await h.tick(); assert.match(h.feedback, /Reconnecting/); assert.equal(reloads, 0);
 offline = false; status.state = 'installing'; await h.tick();
 assert.match(h.feedback, /Installing/); assert.equal(reloads, 0);
 status.installed = release.tag; await h.tick();
 assert.equal(reloads, 0, '安装期间仍需等待后端完成全部软件包校验');
 status.state = 'success'; await h.tick(); assert.equal(reloads, 1); assert.equal(session.size, 0);

 h = loadPage(); offline = true; h.open(false); await flush();
 time += 60000; await h.tick(); assert.equal(h.polls.size, 0);
 assert.equal(h.update.textContent, 'Reload page'); assert.equal(reloads, 1);
 await h.update.click(); assert.equal(reloads, 2); assert.equal(starts.length, 2);

 h = loadPage(); h.open(true); await flush();
 assert.equal(h.update.textContent, 'Reload page'); assert.equal(h.update.disabled, false);
 const previousChecks = packageChecks;
 await h.tick(); assert.equal(packageChecks, previousChecks);
 packages = [{ name: 'luci-app-adguardhome-tk', version: '3.0.0-r1' },
  { name: 'luci-i18n-adguardhome-tk-zh-cn', version: '2.7.0-r3' }];
 time += 10000; await h.tick(); assert.equal(reloads, 2);
 packages[1].version = '3.0.0-r1';
 time += 10000; await h.tick(); assert.equal(reloads, 3); assert.equal(h.polls.size, 0);
});

test('状态栏使用插件自己的核心译名', async () => {
 const catalog = fs.readFileSync(path.join(root, 'po/zh-cn/AdGuardHome.po'), 'utf8');
 const entry = catalog.match(/^msgctxt "([^"]+)"\nmsgid "Core"\nmsgstr "([^"]+)"$/m);
 assert.ok(entry, '核心译名需要独立的翻译上下文');
 const h = harness((text, context) => {
  if (text !== 'Core') return text;
  return context === entry[1] ? entry[2] : '内核';
 });
 await flush();
 assert.equal(h.nodes[0].textContent, '核心: test');
});

test('模式切换, 超时恢复与过期 RPC 响应处理', { timeout: 5000 }, async t => {
 const realNow = Date.now;
 Date.now = () => now;
 t.after(() => { Date.now = realNow; });
 let h = harness(); await flush();
 assert.match(h.redirect(), /Run as dnsmasq upstream server/);
 const before = requests;
 now += 1000; await h.polls[0].fn();
 assert.equal(requests, before, 'normal status does not query each second');
 now += 2000; await h.polls[0].fn();
 assert.equal(requests, before + 1);
 h.page.beginSwitch({ mode: 'exchange', enabled: true });
 assert.equal(h.redirect(), 'Switching');
 await h.page.refresh();
 assert.match(h.redirect(), /Switching/, 'old active redirect must not satisfy new mode');
 info.mode = info.applied_mode = 'exchange'; info.busy = true;
 await h.page.refresh();
 assert.match(h.redirect(), /Switching/, 'held mode lock cannot count as success');
 info.busy = false; info.redirected = false;
 await h.page.refresh();
 assert.match(h.redirect(), /Switching/, 'new UCI mode without redirect flag is not active');
 info.redirected = true; running = false;
 await h.page.refresh();
 assert.match(h.redirect(), /Switching/, 'redirect flag alone cannot imply service is running');
 assert.equal(h.nodes[1].textContent, 'NOT RUNNING');
 running = true;
 await h.page.refresh(); assert.match(h.redirect(), /Switching/, 'requires stable samples');
 await h.page.refresh(); assert.match(h.redirect(), /^Use port 53 instead of dnsmasq/);
 assert.equal(storage.size, 0);
 h.page.beginSwitch({ mode: 'redirect', enabled: true });
 now += 31000; fail = true;
 await h.page.refresh(); assert.match(h.redirect(), /Unable to read switch status/);
 assert.equal(h.nodes[1].textContent, 'Status unavailable');
 fail = false;
 h = harness(); await flush(); assert.match(h.redirect(), /not completed/, 'reload preserves pending timeout');
 info.mode = info.applied_mode = 'redirect';
 await h.page.refresh(); await h.page.refresh();
 assert.match(h.redirect(), /^Forward port 53 requests through the firewall/);
 h.page.beginSwitch({ mode: 'none', enabled: true });
 info.mode = info.applied_mode = 'none'; info.redirected = false;
 await h.page.refresh(); await h.page.refresh(); assert.equal(h.redirect(), 'Do not handle DNS');
 h.page.beginSwitch({ mode: 'none', enabled: false });
 info.enabled = info.applied_enabled = false; running = false;
 await h.page.refresh(); await h.page.refresh(); assert.match(h.redirect(), /Disabled/);
 let resolveOld; held = new Promise(resolve => resolveOld = resolve);
 const old = h.page.refresh();
 h.page.beginSwitch({ mode: 'exchange', enabled: true });
 resolveOld({ ...info }); held = null; await old;
 assert.match(h.redirect(), /Switching/, 'in-flight status cannot overwrite new action');
 await h.page.cancelSwitch(); assert.match(h.redirect(), /Disabled/);
 assert.equal(storage.size, 0);

 const baseSource = fs.readFileSync(path.join(root, 'root/www/luci-static/resources/view/adguardhome/base.js'), 'utf8');
 let applied = 0, cancelled = 0, target;
 const base = new Function('view', 'rpc', 'ui', baseSource)(
  { extend: x => x }, { declare: () => () => Promise.resolve({}) },
  { changes: { apply: checked => { assert.equal(checked, true); applied++; } } }
 );
 base.redirectOption = { formvalue: () => 'exchange' };
 base.enabledOption = { formvalue: () => '1' };
 base.sharedStatus = { beginSwitch: value => target = value, cancelSwitch: () => cancelled++ };
 base.handleSave = () => Promise.reject(Error('invalid port'));
 await assert.rejects(base.handleSaveApply(null, '0'), /invalid port/);
 assert.equal(applied, 0); assert.equal(cancelled, 1);
 assert.deepEqual(target, { mode: 'exchange', enabled: true });
 base.handleSave = () => Promise.resolve();
 await base.handleSaveApply(null, '0');
 assert.equal(applied, 1);

 const rpcSource = fs.readFileSync(path.join(root, 'root/usr/share/rpcd/ucode/luci.adguardhome'), 'utf8').replace(/^#!.*\n/, '').replace(/^import .*;\n/gm, '');
 const config = { redirect: 'exchange', enabled: '1', old_redirect: ['exchange'], old_enabled: ['1'], binpath: '/core' };
 let lock = 2;
 const api = new Function('cursor', 'type', 'trim', 'readfile', 'system', 'die', 'timer', rpcSource)(
  () => ({ get: (pkg, section, name) => config[name], unload() {} }),
  x => Array.isArray(x) ? 'array' : typeof x, x => x.trim(), () => '1', () => lock,
  s => { throw Error(s); }, () => {}
 )['luci.adguardhome'];
 const result = api.getRedirectStatus.call();
 assert.equal(result.applied_mode, 'exchange'); assert.equal(result.applied_enabled, true); assert.equal(result.busy, true);
 lock = 0; assert.equal(api.getRedirectStatus.call().busy, false);
 lock = 1; assert.throws(() => api.getRedirectStatus.call());
});

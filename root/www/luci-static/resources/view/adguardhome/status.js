'use strict';
'require baseclass';
'require fs';
'require poll';
'require rpc';
'require ui';

var pluginVersion = 'dev';
var releaseRepo = 'w9315273/luci-app-adguardhome';
var repositoryURL = 'https://github.com/' + releaseRepo;

var callCoreInfo = rpc.declare({
	object: 'luci.adguardhome',
	method: 'getCoreInfo',
	expect: { '': {} },
	reject: true
});

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name', 'verbose' ],
	expect: { '': {} },
	reject: true
});

var callRedirectStatus = rpc.declare({
	object: 'luci.adguardhome',
	method: 'getRedirectStatus',
	expect: { '': {} },
	reject: true
});

var callPluginUpdate = rpc.declare({
	object: 'luci.adguardhome', method: 'getPluginUpdate', expect: { '': {} }, reject: true
});

var callStartPluginUpdate = rpc.declare({
	object: 'luci.adguardhome', method: 'startPluginUpdate', params: ['tag'], expect: { '': {} }, reject: true
});

function versionParts(tag) {
	var parts = typeof tag === 'string' && /^v(\d+)\.(\d+)\.(\d+)-(\d+)$/.exec(tag);
	return parts ? parts.slice(1).map(Number) : null;
}

function isNewer(tag, installed) {
	var latest = versionParts(tag), current = versionParts(installed);
	if (!latest || !current)
		return false;
	for (var i = 0; i < current.length; i++)
		if (latest[i] !== current[i])
			return latest[i] > current[i];
	return false;
}

function releaseSummary(body) {
	var summaries = Array.from(body.matchAll(/^> \[!IMPORTANT\]\s*\n((?:>[^\n]*(?:\n|$))+)/gm),
		function(match) { return match[1].replace(/^> ?/gm, '').replace(/\x60/g, '').trim(); });
	var chinese = /^zh(?:[-_]|$)/i.test(document.documentElement.lang || L.env.lang || '');
	return summaries.find(function(text) { return /[\u4e00-\u9fff]/.test(text) === chinese; }) || '';
}

var releaseCacheKey = 'adguardhome.latestRelease.' + releaseRepo;
var seenReleaseKey = 'adguardhome.seenRelease.' + releaseRepo;
var releaseCache = null;
var releaseBadge = null;

function cacheRelease(release, ttl) {
	releaseCache = { release: release, until: Date.now() + ttl };
	try { localStorage.setItem(releaseCacheKey, JSON.stringify(releaseCache)); } catch (e) {}
	return releaseCache;
}

async function checkPluginRelease() {
	var now = Date.now();
	try {
		var stored = JSON.parse(localStorage.getItem(releaseCacheKey));
		if (stored && stored.until > now && stored.until <= now + 3600000)
			return stored;
	} catch (e) {}
	// 浏览器禁用存储时, 同一页面仍按相同的间隔检查.
	if (releaseCache && releaseCache.until > now && releaseCache.until <= now + 3600000)
		return releaseCache;

	// 先让其他选项卡看到冷却时间, 即使切页中断请求也不会立即重发.
	var cooldown = cacheRelease(null, 300000);
	var controller = new AbortController();
	var timeout = setTimeout(function() { controller.abort(); }, 10000);
	try {
		var response = await fetch('https://api.github.com/repos/' + releaseRepo + '/releases/latest', {
			credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal
		});
		if (response.ok) {
			var data = await response.json();
			if (!data.draft && !data.prerelease && versionParts(data.tag_name))
				return cacheRelease({ tag: data.tag_name, body: String(data.body || '').slice(0, 24000) }, 3600000);
		}
	} catch (e) {} finally {
		clearTimeout(timeout);
	}
	return cooldown;
}

function pendingPluginUpdate(tag) {
	var key = 'adguardhome.pendingPluginUpdate.' + releaseRepo;
	try {
		if (tag)
			sessionStorage.setItem(key, tag);
		else if (tag === null)
			sessionStorage.removeItem(key);
		else
			return sessionStorage.getItem(key);
	} catch (e) {}
}

function pluginUpdateError(reason) {
	return {
		unsupported: _('Plugin updates require the apk package manager.'),
		not_installed: _('The plugin package was not found on this router.'),
		not_newer: _('Already up to date'),
		busy: _('Another update is running. Try again when it finishes.'),
		download_failed: _('The router could not download the update. Check its network connection and try again.'),
		asset_missing: _('The release is missing a required package.'),
		digest_missing: _('The release is missing a required SHA-256 digest.'),
		checksum_failed: _('Package verification failed.'),
		install_failed: _('The package manager could not install the update.'),
		version_mismatch: _('The package name or version does not match the release.'),
		interrupted: _('The plugin update was interrupted.'),
		package_changed: _('The installed packages changed during the update. Try again.')
	}[reason] || _('Unable to update the plugin.');
}

var openUpdateDialog = null;

async function targetPackagesInstalled(tag) {
	// 旧发布包可能不提供自升级 RPC, 此时使用系统软件包页面的只读接口.
	var packages = await fs.exec_direct('/usr/libexec/package-manager-call', ['list-installed'], 'json');
	if (!Array.isArray(packages))
		return false;
	var version = tag.slice(1).replace('-', '-r');
	var main = packages.find(function(pkg) { return pkg.name === 'luci-app-adguardhome-tk'; });
	var lang = packages.find(function(pkg) { return pkg.name === 'luci-i18n-adguardhome-tk-zh-cn'; });
	return !!main && main.version === version && (!lang || lang.version === version);
}

function showPluginUpdate(release, resume) {
	if (openUpdateDialog) {
		openUpdateDialog(release);
		return;
	}
	var tag = release.tag;
	var tracking = !!resume, starting = false, reading = false, visible = false;
	var firstDisconnect = 0, reloadOffered = false, startError = '';
	var nextPackageCheck = 0;
	var installed = E('span', {}, pluginVersion);
	var feedback = E('p', { 'class': 'agh-release-progress', 'role': 'status' });
	var cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': close }, _('Cancel'));
	var update = E('button', { 'type': 'button', 'class': 'btn cbi-button-action', 'disabled': true,
		'click': start }, _('Update'));
	var summary = E('p', { 'class': 'agh-release-summary' });
	var body = [E('div', { 'class': 'agh-release-versions' }, [
		installed, E('span', { 'aria-hidden': 'true' }, '→'), E('strong', {}, tag)
	]), summary, feedback];
	body.push(E('div', { 'class': 'right agh-release-actions' }, [
		E('a', { 'href': repositoryURL + '/releases/tag/' + tag,
			'target': '_blank', 'rel': 'noopener noreferrer' }, _('View release notes')),
		cancel, update
	]));

	function open(details) {
		if (details.tag === tag)
			summary.textContent = releaseSummary(details.body || '');
		visible = true;
		ui.showModal(_('LuCI plugin update available'), body, 'agh-release-dialog');
		poll.add(refresh, 2);
		refresh();
	}

	function close() {
		visible = false;
		ui.hideModal();
		if (!tracking) {
			openUpdateDialog = null;
			poll.remove(refresh);
		}
	}

	function finish() {
		tracking = false;
		pendingPluginUpdate(null);
		poll.remove(refresh);
		window.location.reload();
	}

	function paint(info) {
		var phase = {
			downloading: _('Downloading packages on the router...'),
			verifying: _('Verifying packages...'),
			installing: _('Installing packages...')
		}[info.state];
		var sameTarget = info.target === tag;
		var failed = sameTarget && info.state === 'failure';
		if (info.installed)
			installed.textContent = info.installed;
		if (tracking && sameTarget && info.state === 'success' && info.installed === tag) {
			finish();
			return;
		}
		if (phase && sameTarget) {
			startError = '';
			tracking = true;
			pendingPluginUpdate(tag);
		} else if (tracking) {
			if (sameTarget && info.state === 'success')
				startError = pluginUpdateError('version_mismatch');
			else if (info.state === 'idle' && !startError)
				startError = pluginUpdateError('interrupted');
			tracking = false;
			pendingPluginUpdate(null);
		}
		var unavailable = !info.supported ? 'unsupported' : !info.installed ? 'not_installed' :
			!isNewer(tag, info.installed) ? 'not_newer' : '';
		cancel.textContent = phase ? _('Close') : _('Cancel');
		update.disabled = !!phase || !!unavailable || !L.hasViewPermission();
		update.textContent = failed || startError ? _('Retry') : _('Update');
		feedback.textContent = phase ? (sameTarget ? phase : pluginUpdateError('busy')) :
			startError || (failed ? pluginUpdateError(info.reason) : unavailable ? pluginUpdateError(unavailable) : '');
		if (!phase) {
			poll.remove(refresh);
			if (!visible)
				openUpdateDialog = null;
		}
	}

	async function refresh() {
		if (visible && !feedback.isConnected)
			visible = false;
		if (!visible && !tracking) {
			poll.remove(refresh);
			return;
		}
		if (starting || reading)
			return;
		reading = true;
		try {
			var info = await callPluginUpdate();
			firstDisconnect = 0;
			nextPackageCheck = 0;
			reloadOffered = false;
			if (visible || tracking)
				paint(info);
		} catch (e) {
			if (!visible && !tracking)
				return;
			reloadOffered = true;
			update.disabled = false;
			update.textContent = _('Reload page');
			feedback.textContent = tracking ? _('Reconnecting to the router...') : _('Unable to read plugin update status.');
			firstDisconnect = firstDisconnect || Date.now();
			if (tracking && Date.now() >= nextPackageCheck) {
				nextPackageCheck = Date.now() + 10000;
				if (await targetPackagesInstalled(tag).catch(function() { return false; })) {
					finish();
					return;
				}
			}
			if (Date.now() - firstDisconnect >= 60000) {
				poll.remove(refresh);
				pendingPluginUpdate(null);
				tracking = false;
				feedback.textContent = _('Unable to confirm the installed version. Reload the page to check.');
				if (!visible)
					openUpdateDialog = null;
			}
		} finally {
			reading = false;
		}
	}

	async function start() {
		if (update.disabled || starting)
			return;
		if (reloadOffered) {
			window.location.reload();
			return;
		}
		starting = true;
		update.disabled = true;
		cancel.textContent = _('Close');
		feedback.textContent = _('Starting plugin update...');
		startError = '';
		tracking = true;
		pendingPluginUpdate(tag);
		try {
			var result = await callStartPluginUpdate(tag);
			if (!result.started)
				startError = pluginUpdateError(result.reason);
		} catch (e) {
			// rpcd 可能在安装时重载, 通过任务状态确认启动结果.
			startError = _('Unable to confirm that the plugin update started.');
		} finally {
			starting = false;
		}
		poll.add(refresh, 2);
		await refresh();
	}

	openUpdateDialog = open;
	if (resume) {
		poll.add(refresh, 2);
		refresh();
	} else {
		open(release);
	}
}

function getReleaseBadge(badgeStyle) {
	if (releaseBadge)
		return releaseBadge;
	var release, seenTag, timer, checking = false;
	try { seenTag = localStorage.getItem(seenReleaseKey); } catch (e) {}
	var button = E('button', { 'type': 'button', 'class': 'agh-release-badge', 'style': badgeStyle,
		'aria-haspopup': 'dialog', 'click': function() {
			if (!release)
				return;
			seenTag = release.tag;
			button.classList.remove('agh-unread');
			try { localStorage.setItem(seenReleaseKey, seenTag); } catch (e) {}
			showPluginUpdate(release, false);
		} }, _('New version'));
	button.style.display = 'none';
	releaseBadge = button;

	var pendingTag = pendingPluginUpdate();
	if (isNewer(pendingTag, pluginVersion)) {
		release = { tag: pendingTag };
		button.style.display = 'inline-flex';
		button.classList.toggle('agh-unread', seenTag !== pendingTag);
		showPluginUpdate(release, true);
	} else if (pendingTag) {
		pendingPluginUpdate(null);
	}

	async function refresh() {
		if (checking)
			return;
		checking = true;
		try {
			var entry = await checkPluginRelease();
			var pending = pendingPluginUpdate();
			if (isNewer(pending, pluginVersion))
				release = entry.release && entry.release.tag === pending ? entry.release : { tag: pending };
			else
				release = entry.release && isNewer(entry.release.tag, pluginVersion) ? entry.release : null;
			button.style.display = release ? 'inline-flex' : 'none';
			button.classList.toggle('agh-unread', !!release && seenTag !== release.tag);
			clearTimeout(timer);
			timer = setTimeout(refresh, Math.max(1, entry.until - Date.now()));
		} finally {
			checking = false;
		}
	}

	window.addEventListener('storage', function(event) {
		if (event.key === releaseCacheKey)
			refresh();
		else if (event.key === seenReleaseKey) {
			seenTag = event.newValue;
			button.classList.toggle('agh-unread', !!release && seenTag !== release.tag);
		}
	});
	refresh();
	return button;
}

function modeLabel(mode) {
	return {
		none: _('Do not handle DNS'),
		'dnsmasq-upstream': _('Run as dnsmasq upstream server'),
		redirect: _('Forward port 53 requests through the firewall'),
		exchange: _('Use port 53 instead of dnsmasq')
	}[mode] || _('Status unavailable');
}

function coreIsRunning(services, binpath) {
	var instances = services.AdGuardHome && services.AdGuardHome.instances;
	if (!instances)
		return false;

	return Object.keys(instances).some(function(name) {
		var instance = instances[name];
		return instance.running === true && Array.isArray(instance.command) && instance.command[0] === binpath;
	});
}

return baseclass.extend({
	pluginVersion: pluginVersion,
	repositoryURL: repositoryURL,
	render: function() {
		var badgeStyle = 'display:inline-flex;align-items:center;padding:0.4em 0.8em;' +
			'border:1px solid;border-radius:999px;font-weight:600;line-height:1.4;';
		var coreLabel = _('Core', 'AdGuard Home status');
		var coreBadge = E('span', { 'style': badgeStyle }, _('Collecting data...'));
		var serviceBadge = E('span', { 'style': badgeStyle }, _('Collecting data...'));
		var redirectBadge = E('span', { 'style': badgeStyle }, _('Collecting data...'));
		var badges = E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:0.6em;padding:0.6em;' },
			[coreBadge, serviceBadge, redirectBadge]);
		var node = E('div', { 'class': 'cbi-section' }, [badges]);
		if (versionParts(pluginVersion))
			badges.appendChild(getReleaseBadge(badgeStyle));

		function setBadge(badge, label, state) {
			badge.textContent = label;
			badge.style.backgroundColor = state === 'pending' ? '#fef3c7' : state === true ? '#dcfce7' : state === false ? '#fee2e2' : '#e5e7eb';
			badge.style.color = state === 'pending' ? '#92400e' : state === true ? '#14532d' : state === false ? '#7f1d1d' : '#374151';
			badge.style.borderColor = state === 'pending' ? '#fcd34d' : state === true ? '#86efac' : state === false ? '#fca5a5' : '#d1d5db';
		}

		function refreshCore() {
			return callCoreInfo().then(function(info) {
				if (!info.core_exists)
					setBadge(coreBadge, coreLabel + ': ' + _('no core'), false);
				else if (!info.version)
					setBadge(coreBadge, coreLabel + ': ' + _('core error'), false);
				else if (!info.config_exists)
					setBadge(coreBadge, coreLabel + ': ' + info.version + ' (' + _('no config') + ')', false);
				else
					setBadge(coreBadge, coreLabel + ': ' + info.version, true);
			}).catch(function() {
				setBadge(coreBadge, coreLabel + ': ' + _('Status unavailable'), null);
			});
		}

		var storageKey = 'adguardhome.pendingSwitch';
		var pending = null;
		var generation = 0;
		var stable = 0;
		var nextRefresh = 0;
		var inFlight = null;
		try {
			var saved = JSON.parse(sessionStorage.getItem(storageKey));
			if (saved && typeof saved.mode === 'string' && typeof saved.enabled === 'boolean' &&
				typeof saved.started === 'number')
				pending = saved;
		} catch (e) {}

		function remember() {
			try {
				if (pending)
					sessionStorage.setItem(storageKey, JSON.stringify(pending));
				else
					sessionStorage.removeItem(storageKey);
			} catch (e) {}
		}

		function showPending(running) {
			var label = Date.now() - pending.started >= 30000
				? _('Switch not completed; check the log') : _('Switching');
			if (typeof running === 'boolean')
				setBadge(serviceBadge, running ? _('RUNNING') : _('NOT RUNNING'), running);
			else
				setBadge(serviceBadge, _('Checking service…'), 'pending');
			setBadge(redirectBadge, label, 'pending');
		}

		function beginSwitch(target) {
			generation++;
			stable = 0;
			nextRefresh = 0;
			pending = { mode: target.mode, enabled: target.enabled, started: Date.now() };
			remember();
			showPending();
		}

		function cancelSwitch() {
			generation++;
			pending = null;
			stable = 0;
			nextRefresh = 0;
			remember();
			return refreshStatus();
		}

		function matches(info, running, target) {
			return !info.busy && info.mode === target.mode && info.enabled === target.enabled &&
				info.applied_enabled === target.enabled && running === target.enabled &&
				(!target.enabled || info.applied_mode === target.mode) &&
				info.redirected === (target.enabled && target.mode !== 'none');
		}

		function refreshStatus() {
			if (inFlight)
				return inFlight;
			var currentGeneration = generation;
			var requestedAt = Date.now();
			inFlight = Promise.all([callRedirectStatus(), callServiceList('AdGuardHome', true)]).then(function(results) {
				if (currentGeneration !== generation)
					return;
				var info = results[0];
				var running = coreIsRunning(results[1], info.binpath);
				// Recover switching feedback after navigation or an apply from another page.
				if (!pending && (info.busy || info.mode !== info.applied_mode || info.enabled !== info.applied_enabled))
					beginSwitch(info);
				if (pending) {
					stable = matches(info, running, pending) ? stable + 1 : 0;
					// Two consecutive samples avoid declaring a short-lived process healthy.
					if (stable < 2) {
						showPending(running);
						return;
					}
					pending = null;
					remember();
				}
				setBadge(serviceBadge, running ? _('RUNNING') : _('NOT RUNNING'), running);
				var active = info.redirected && running && info.mode === info.applied_mode;
				var label = modeLabel(info.mode);
				if (!info.enabled)
					label += ' (' + _('Disabled') + ')';
				else if (info.mode !== 'none' && !active)
					label += ' (' + _('Not redirect') + ')';
				setBadge(redirectBadge, label,
					!info.enabled || info.mode === 'none' ? null : active);
			}).catch(function() {
				if (currentGeneration !== generation)
					return;
				stable = 0;
				if (pending) {
					showPending();
					setBadge(serviceBadge, _('Status unavailable'), null);
					setBadge(redirectBadge, _('Unable to read switch status') + ' (' + modeLabel(pending.mode) + ')', null);
				} else {
					setBadge(serviceBadge, _('Status unavailable'), null);
					setBadge(redirectBadge, _('Status unavailable'), null);
				}
			}).then(function() {
				nextRefresh = requestedAt + (pending ? 1000 : 3000);
				inFlight = null;
			});
			return inFlight;
		}

		if (pending)
			showPending();
		refreshCore();
		refreshStatus();
		poll.add(function() {
			if (Date.now() >= nextRefresh)
				return refreshStatus();
		}, 1);

		return { node: node, refresh: function() {
			return Promise.all([refreshCore(), refreshStatus()]);
		}, beginSwitch: beginSwitch, cancelSwitch: cancelSwitch };
	}
});

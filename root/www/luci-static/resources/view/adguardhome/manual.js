'use strict';
'require view';
'require rpc';
'require view/adguardhome/status as status';

var callManualConfig = rpc.declare({
	object: 'luci.adguardhome',
	method: 'getManualConfig',
	expect: { '': {} },
	reject: true
});

var callSetManualConfig = rpc.declare({
	object: 'luci.adguardhome',
	method: 'setManualConfig',
	params: [ 'content', 'revision' ],
	expect: { '': {} },
	reject: true
});

var callChangeWebPassword = rpc.declare({
	object: 'luci.adguardhome',
	method: 'changeWebPassword',
	params: [ 'hash', 'revision' ],
	expect: { '': {} },
	reject: true
});

var codeMirrorLoader;
var bcryptLoader;

function loadBcrypt() {
	if (window.TwinBcrypt)
		return Promise.resolve(window.TwinBcrypt);

	if (!bcryptLoader) {
		bcryptLoader = new Promise(function(resolve, reject) {
			var script = document.createElement('script');
			script.src = L.resource('twin-bcrypt.min.js');
			script.onload = function() {
				if (window.TwinBcrypt)
					resolve(window.TwinBcrypt);
				else
					reject(new Error('bcrypt unavailable'));
			};
			script.onerror = reject;
			document.head.appendChild(script);
		}).catch(function(error) {
			bcryptLoader = null;
			throw error;
		});
	}

	return bcryptLoader;
}

function loadCodeMirror() {
	if (window.CodeMirror)
		return Promise.resolve(window.CodeMirror);
	if (!codeMirrorLoader) {
		codeMirrorLoader = new Promise(function(resolve, reject) {
			var stylesheet = document.createElement('link');
			stylesheet.rel = 'stylesheet';
			stylesheet.href = L.resource('codemirror/lib/codemirror.css');
			document.head.appendChild(stylesheet);
			var theme = document.createElement('link');
			theme.rel = 'stylesheet';
			theme.href = L.resource('codemirror/theme/dracula.css');
			document.head.appendChild(theme);
			var script = document.createElement('script');
			script.src = L.resource('codemirror/lib/codemirror.js');
			script.onload = function() {
				var yaml = document.createElement('script');
				yaml.src = L.resource('codemirror/mode/yaml/yaml.js');
				yaml.onload = function() { resolve(window.CodeMirror); };
				yaml.onerror = reject;
				document.head.appendChild(yaml);
			};
			script.onerror = reject;
			document.head.appendChild(script);
		});
	}
	return codeMirrorLoader;
}

return view.extend({
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	load: function() {
		return callManualConfig().catch(function() {
			return { content: '', template: '', source: 'error' };
		});
	},

	render: function(initial) {
		var sharedStatus = status.render();
		var config = initial;
		var readonly = !L.hasViewPermission();
		var editor;
		var message = E('span', { 'role': 'status' }, '');
		var configArea = E('textarea', {
			'class': 'cbi-input-textarea',
			'rows': 20,
			'wrap': 'off',
			'style': 'width:100%;box-sizing:border-box;font-family:monospace;'
		});
		var editorWrap = E('div', { 'class': 'agh-editor-wrap' }, configArea);
		var templateButton = E('button', {
			'class': 'btn cbi-button', 'type': 'button'
		}, _('Use template'));
		var reloadButton = E('button', {
			'class': 'btn cbi-button', 'type': 'button', 'style': 'margin-left:0.6em;'
		}, _('Reload Config'));
		var saveButton = E('button', {
			'class': 'btn cbi-button cbi-button-apply', 'type': 'button', 'style': 'margin-left:0.6em;'
		}, _('Save & Apply'));
		var passwordInput = E('input', {
			'class': 'cbi-input-password', 'type': 'password',
			'id': 'agh-web-password', 'autocomplete': 'new-password', 'spellcheck': 'false'
		});
		var passwordButton = E('button', {
			'class': 'btn cbi-button cbi-button-apply', 'type': 'button'
		}, _('Change password'));
		var passwordMessage = E('span', { 'role': 'status' }, '');
		var passwordPanel = E('div', { 'class': 'agh-toolbar agh-password-controls' }, [
			E('label', { 'for': 'agh-web-password' }, _('Change browser management password')),
			passwordInput, passwordButton, passwordMessage
		]);

		function setBusy(busy) {
			var locked = busy || readonly || !config.revision;
			reloadButton.disabled = busy;
			saveButton.disabled = configArea.readOnly = locked;
			templateButton.disabled = locked || !config.template;
			passwordInput.disabled = passwordButton.disabled = locked || config.source !== 'current';
			if (editor)
				editor.setOption('readOnly', locked);
		}

		function content() {
			return editor ? editor.getValue() : configArea.value;
		}

		function dirty() {
			return content() !== (config.content || '').replace(/\r\n?/g, '\n');
		}

		function showConfig(text, reset) {
			if (editor) {
				editor.setValue(text);
				// 重新载入后撤销栈不能带回旧密码或旧配置.
				if (reset)
					editor.clearHistory();
			} else
				configArea.value = text;
		}

		function refreshConfig() {
			return callManualConfig().then(function(result) {
				if (!result.revision || result.source === 'error')
					throw new Error();
				config = result;
				showConfig(config.content, true);
				message.textContent = '';
				sharedStatus.refresh();
			}).catch(function() {
				// 保留编辑区内容供复制, 直到重新取得与磁盘内容匹配的版本.
				config.revision = null;
				message.textContent = _('Unable to read config');
			});
		}

		function failure(result, fallback) {
			if (result.reason === 'conflict')
				return _('Config changed on disk. Copy any edits you want to keep before reloading.');
			if (result.reason === 'busy')
				return _('Another core task is running. This operation did not start. Try again when it finishes.');
			if (result.reason === 'reload_failed')
				return _('Service reload failed. Reload the configuration to check the saved changes.');
			if (result.reason === 'validation_failed')
				return _('Configuration validation failed.') + (result.log ? ' ' + result.log : '');
			return fallback;
		}

		function canDiscard() {
			return !dirty() || window.confirm(_('Discard unsaved YAML changes?'));
		}

		templateButton.addEventListener('click', function() {
			if (!canDiscard())
				return;
			message.textContent = passwordMessage.textContent = '';
			showConfig(config.template, false);
		});
		reloadButton.addEventListener('click', function() {
			if (!canDiscard())
				return;
			setBusy(true);
			passwordMessage.textContent = '';
			return refreshConfig().finally(function() { setBusy(false); });
		});
		saveButton.addEventListener('click', function() {
			setBusy(true);
			passwordMessage.textContent = '';
			message.textContent = _('Saving...');
			return callSetManualConfig(content(), config.revision).then(function(result) {
				if (!result.saved) {
					message.textContent = failure(result, _('Save failed'));
					return;
				}
				// 服务重载可能迁移 YAML, 保存成功后以实际落盘的版本为准.
				return refreshConfig().then(function() {
					if (config.revision)
						message.textContent = result.validated === false ? _('Saved without validation (core missing).') : _('Saved');
				});
			}).catch(function() {
				message.textContent = _('Save failed');
			}).finally(function() { setBusy(false); });
		});
		passwordButton.addEventListener('click', function() {
			message.textContent = '';
			if (dirty()) {
				passwordMessage.textContent = _('Save or reload your YAML changes before changing the password.');
				return;
			}
			var password = passwordInput.value;
			if (!password) {
				passwordMessage.textContent = _('New password') + ' ' + _('is empty');
				return;
			}

			setBusy(true);
			passwordMessage.textContent = _('Changing password...');
			return loadBcrypt().then(function(bcrypt) {
				var hash = bcrypt.hashSync(password);
				password = null;
				passwordInput.value = '';
				return callChangeWebPassword(hash, config.revision);
			}).then(function(result) {
				if (!result.changed) {
					passwordMessage.textContent = failure(result, _('Password change failed'));
					return;
				}
				passwordMessage.textContent = _('Password changed');
				return refreshConfig();
			}).catch(function() {
				passwordMessage.textContent = _('Password change failed');
			}).finally(function() { setBusy(false); });
		});
		showConfig(config.content || '', true);
		setBusy(false);
		if (!config.revision)
			message.textContent = _('Unable to read config');

		var page = E('div', {}, [
			E('link', { 'rel': 'stylesheet', 'href': L.resource('view/adguardhome/compact.css') }),
			sharedStatus.node,
			E('div', { 'class': 'cbi-section agh-compact-card agh-manual-card' }, [
				editorWrap,
				E('div', { 'class': 'agh-manual-toolbar' }, [
					passwordPanel,
					E('div', { 'class': 'agh-toolbar agh-config-actions' }, [message, templateButton, reloadButton, saveButton])
				])
			])
		]);
		loadCodeMirror().then(function(CodeMirror) {
			editor = CodeMirror.fromTextArea(configArea, {
				mode: 'text/yaml',
				readOnly: configArea.readOnly,
				lineNumbers: true,
				theme: 'dracula',
				lineWrapping: true,
				matchBrackets: true
			});
			editor.getWrapperElement().style.fontSize = '15px';
			editor.getWrapperElement().style.lineHeight = '1.5';
			// Twenty lines at 1.5em, plus CodeMirror's vertical content padding.
			editor.setSize(null, 'calc(30em + 8px)');
			editor.refresh();
		}).catch(function() {
			message.textContent = _('Unable to load editor');
		});
		return page;
	}
});

/* 弹窗只读取当前标签页的快照。播放器行为由内容脚本处理。 */
(() => {
  'use strict';

  const U = globalThis.BiliOpedParse;
  const M = globalThis.BiliOpedMarks;
  const $ = (id) => document.getElementById(id);
  const switches = ['enabled', 'autoSkipOp', 'autoSkipEd', 'preferManual', 'showPanel', 'showToast',
    'autoCollapseFullscreen', 'hideInMini', 'prefetchNext', 'panelCollapsed', 'ugcPreview'];
  const numbers = ['delaySec', 'fixedOpSec', 'fixedEdSec'];
  const modes = ['edAction', 'ugcChapters', 'ugcEnding', 'ugcFingerprint'];

  let tabId, state, activeVideo = '';
  let injectTried = false, canInject = false;
  let refreshing = false;
  const pending = new Map();

  function message(id, text, warn = false) {
    $(id).textContent = text;
    $(id).classList.toggle('warn', warn);
  }

  function disarm(button) {
    const saved = pending.get(button);
    if (!saved) return;
    clearTimeout(saved.timer);
    button.classList.remove('armed');
    button.textContent = saved.label;
    pending.delete(button);
  }

  // 两次点击必须针对同一个对象。导入或标签页内容变化后需重新确认。
  function confirmed(button, label, token = '') {
    const previous = pending.get(button);
    disarm(button);
    if (previous?.token === token) return true;
    pending.set(button, {
      label: button.textContent,
      token,
      timer: setTimeout(() => disarm(button), 5000),
    });
    button.classList.add('armed');
    button.textContent = label;
    return false;
  }

  function onClick(id, action, feedback = 'error-note') {
    const button = $(id);
    button.addEventListener('click', async () => {
      if (button.getAttribute('aria-busy') === 'true') return;
      button.setAttribute('aria-busy', 'true');
      message('error-note', '');
      try {
        await action(button);
      } catch (err) {
        message(feedback, err.message || '操作失败，请重试', true);
      } finally {
        button.removeAttribute('aria-busy');
      }
    });
  }

  function bindTabs(savedTab) {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    function select(tab, persist = true) {
      for (const button of tabs) {
        const active = button === tab;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
        $(button.getAttribute('aria-controls')).hidden = !active;
      }
      if (!persist) return;
      for (const button of pending.keys()) disarm(button);
      chrome.storage.local.set({ popupTab: tab.id.slice(8) }).catch(() => {
        message('error-note', '无法记住当前分页', true);
      });
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => select(tab));
      tab.addEventListener('keydown', (event) => {
        const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        select(tabs[next]);
        tabs[next].focus();
      });
    });
    select(tabs.find((tab) => tab.id === 'tab-btn-' + savedTab) || tabs[0], false);
  }

  function fillForm(settings) {
    for (const key of switches) $(key).checked = !!settings[key];
    $('enabled').checked = !!(settings.enabled && settings.autoSkip);
    $('tab-skip').classList.toggle('paused', !$('enabled').checked);
    for (const key of [...numbers, ...modes]) $(key).value = String(settings[key]);
    $('panelOpacity').value = Math.round(settings.panelOpacity * 100);
    $('opacity-value').value = $('panelOpacity').value + '%';
  }

  function bindForm(settings) {
    fillForm(settings);
    // 同一个播放器里的手动收起、其他窗口的修改都要即时反映在弹窗中。
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      for (const [key, change] of Object.entries(changes)) {
        if (!Object.hasOwn(U.SETTINGS_DEFAULTS, key)) continue;
        const value = change.newValue ?? U.SETTINGS_DEFAULTS[key];
        settings[key] = value;
        if (switches.includes(key)) $(key).checked = !!value;
        if (numbers.includes(key) || modes.includes(key)) $(key).value = String(value);
        if (key === 'panelOpacity') {
          $('panelOpacity').value = Math.round(value * 100);
          $('opacity-value').value = $('panelOpacity').value + '%';
        }
      }
      $('enabled').checked = !!(settings.enabled && settings.autoSkip);
      $('tab-skip').classList.toggle('paused', !$('enabled').checked);
      renderLearning();
    });
    $('panelOpacity').addEventListener('input', () => {
      $('opacity-value').value = $('panelOpacity').value + '%';
    });
    for (const key of [...switches, ...numbers, ...modes, 'panelOpacity']) {
      const field = $(key);
      field.addEventListener('change', async () => {
        let value = field.value;
        if (switches.includes(key)) value = field.checked;
        if (numbers.includes(key)) {
          value = Math.max(0, Math.min(600, Math.round(Number(value) || 0)));
          field.value = String(value);
        }
        if (key === 'panelOpacity') value = Number(value) / 100;
        try {
          // 旧版的 autoSkip 仍与总开关保持一致。
          await chrome.storage.sync.set(key === 'enabled' ? { enabled: value, autoSkip: value } : { [key]: value });
          message('error-note', '');
          renderLearning();
        } catch {
          message('error-note', '设置保存失败，请重试', true);
          fillForm(await chrome.storage.sync.get(U.SETTINGS_DEFAULTS).catch(() => settings));
        }
      });
    }
    onClick('btn-reset-pos', async () => {
      await chrome.storage.sync.set({ panelPos: null });
      message('look-note', '面板已恢复到默认位置');
    }, 'look-note');
  }

  function renderLearning() {
    const id = state?.media?.kind === 'video' ? state.media.id : '';
    if (id !== activeVideo) {
      activeVideo = id;
      $('fp-alias').value = state?.fpAlias || '';
      message('fp-note', '');
    }
    $('fp-group').hidden = !id;
    $('preview-option').hidden = $('ugcFingerprint').value !== 'auto';
    const waiting = !id ? '在普通投稿页播放时开始学习' : state.disabled || !$('enabled').checked ?
      '已暂停学习' : state.duration && state.duration < 60 ? '不足 60 秒的投稿不参与学习' :
        state.error || '等待播放和可用的音视频信号';
    const text = $('ugcFingerprint').value === 'off' ? '' : state?.fpStatus || waiting;
    if ($('fp-status').textContent !== text) message('fp-status', text);
  }

  async function saveAlias() {
    const id = activeVideo;
    if (!id) return;
    const name = $('fp-alias').value.trim();
    if (name && !/^[\p{Script=Han}a-zA-Z0-9 _-]{1,32}$/u.test(name)) {
      throw new Error('请使用中文、字母、数字、空格、短横线或下划线');
    }
    const result = await chrome.runtime.sendMessage({ cmd: 'editPreference', field: 'fpAliases', key: id, value: name });
    if (id !== activeVideo) return;
    if (!result?.ok) throw new Error(result?.error || '系列名保存失败，请重试');
    message('fp-note', name ? '已保存，之后采集的指纹会进入此系列' : '已恢复自动分组');
  }

  async function clearLearning(button) {
    if (!confirmed(button, '再点一次清空指纹')) return;
    await chrome.storage.sync.set({ ugcFingerprint: 'off' });
    $('ugcFingerprint').value = 'off';
    renderLearning();
    const result = await chrome.runtime.sendMessage({ cmd: 'fp', action: 'clear' });
    if (!result?.ok) throw new Error('未能清空指纹，请重试');
    message('fp-note', '指纹已清空，手动标记和系列名已保留');
  }

  function renderState(next, fallback = '请打开 B 站视频或番剧') {
    if (state?.editScope !== next?.editScope) {
      disarm($('btn-series'));
      disarm($('btn-clear'));
    }
    state = next;
    renderLearning();
    const ready = !!state?.media?.key;
    $('status-card').classList.toggle('compact', !canInject && !state?.media);
    const series = state?.seriesLabel || '本季';
    $('state-media').textContent = state?.media?.label || fallback;
    $('state-time').textContent = state?.media ? U.formatTime(state.time) + ' / ' + U.formatTime(state.duration) : '';
    $('state-progress').value = state?.duration ? state.time / state.duration : 0;
    for (const type of ['op', 'ed']) {
      const segment = state?.segments?.find((s) => s.type === type);
      const source = segment?.src === 'series' ? series + '规则' : U.SOURCE_LABEL[segment?.src];
      $('btn-skip-' + type).disabled = !ready || !segment || state.disabled;
      $('range-' + type).textContent = segment ? U.formatTime(segment.from) + ' – ' + U.formatTime(segment.to)
        : state?.disabled ? '已禁用' : state?.loading ? '识别中…' : '未识别';
      $('source-' + type).textContent = source || '';
    }
    message('state-note', state?.error || state?.hint || '', !!state?.error);
    $('btn-toggle').disabled = !ready;
    $('btn-toggle').textContent = state?.disabled ? '启用本视频' : '禁用本视频';
    $('btn-clear').disabled = !ready;
    $('btn-clear').title = state?.hasSeries ? '清除当前标记及' + series + '规则' : '清除当前标记';
    $('btn-series').hidden = !(ready && state.seriesKey && state.hasMark);
    if (!pending.has($('btn-series'))) $('btn-series').textContent = '套用' + series;
  }

  const ensureInjected = () => chrome.runtime.sendMessage({ cmd: 'ensureInjected', tabId }).catch(() => null);
  async function getState() {
    const response = await chrome.tabs.sendMessage(tabId, { cmd: 'getState' }).catch(() => null);
    return response?.ok ? response.state : null;
  }

  async function refreshState() {
    if (refreshing) return;
    if (tabId == null) return renderState(null, '无法读取当前标签页');
    if (!canInject) return renderState(null);
    refreshing = true;
    try {
      let next = await getState();
      if (!next && !injectTried) {
        injectTried = true;
        renderState(null, '正在连接播放器…');
        await ensureInjected();
        await new Promise((resolve) => setTimeout(resolve, 250));
        next = await getState();
      }
      renderState(next);
    } finally {
      refreshing = false;
    }
  }

  async function send(cmd, type) {
    if (tabId == null) throw new Error('无法读取当前标签页');
    if (cmd === 'rescan') await ensureInjected();
    const expectedKey = cmd === 'rescan' ? undefined : state?.media?.key;
    const expectedScope = ['clearMarks', 'applyToSeries'].includes(cmd) ? state?.editScope : undefined;
    const result = await chrome.tabs.sendMessage(tabId, { cmd, type, expectedKey, expectedScope }).catch(() => null);
    if (!result?.ok) {
      await refreshState();
      throw new Error(result?.error || '请在 B 站播放页重试');
    }
    if (cmd === 'toggleDisabled') return refreshState();
    setTimeout(refreshState, 200);
  }

  function bindActions() {
    for (const type of ['op', 'ed']) onClick('btn-skip-' + type, () => send('skip', type));
    onClick('btn-toggle', () => send('toggleDisabled'));
    onClick('btn-rescan', () => send('rescan'));
    onClick('btn-clear', (button) => {
      if (state?.hasSeries && !confirmed(button, '含' + state.seriesLabel + '规则', state.editScope)) return;
      return send('clearMarks');
    });
    onClick('btn-series', (button) => {
      if (state?.hasSeries && !confirmed(button, '确认更新', state.editScope)) return;
      return send('applyToSeries');
    });
    onClick('fp-save', saveAlias, 'fp-note');
    onClick('fp-clear', clearLearning, 'fp-note');
    $('fp-alias').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) $('fp-save').click();
    });
  }

  function updateCount(marks) {
    $('mark-count').textContent = Object.keys(marks || {}).length + ' 条';
  }

  function toggleImport(open) {
    $('import-panel').hidden = !open;
    $('btn-import').setAttribute('aria-expanded', String(open));
    disarm($('btn-import-apply'));
    disarm($('btn-wipe'));
    message('data-note', '');
    if (open) $('import-text').focus();
    else $('import-text').value = '';
  }

  async function exportMarks() {
    const { marks } = await chrome.storage.local.get({ marks: {} });
    const json = JSON.stringify(marks, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      message('data-note', '已复制 ' + Object.keys(marks).length + ' 条标记到剪贴板');
    } catch {
      toggleImport(true);
      $('import-text').value = json;
      $('import-text').select();
      message('data-note', '无法写入剪贴板，已选中备份，请按 Ctrl+C 复制。', true);
    }
  }

  async function importMarks(button) {
    const text = $('import-text').value;
    const parsed = M.parse(text);
    const { marks } = await chrome.storage.local.get({ marks: {} });
    if ($('import-panel').hidden || text !== $('import-text').value) return;
    const result = M.plan(marks, parsed);
    const replaced = result.conflicts.length;
    const skipped = result.skipped ? '，跳过 ' + result.skipped + ' 条歧义旧标记' : '';
    if (replaced && !confirmed(button, '确认覆盖 ' + replaced + ' 段', JSON.stringify(result.conflicts))) {
      message('data-note', '将新增 ' + result.added + ' 段，覆盖 ' + replaced + ' 段' + skipped + '。请再次点击确认。', true);
      return;
    }
    const saved = await chrome.runtime.sendMessage({
      cmd: 'editMarks', action: 'import', text, expectedConflicts: JSON.stringify(result.conflicts),
    });
    if (!saved?.ok) throw new Error(saved?.error || '导入失败，请重试');
    toggleImport(false);
    const summary = saved.added || saved.replaced ? '新增 ' + saved.added + ' 段，更新 ' + saved.replaced + ' 段' : '标记已存在';
    message('data-note', summary + skipped, result.skipped > 0);
  }

  function bindData(marks) {
    updateCount(marks);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.marks) return;
      updateCount(changes.marks.newValue);
      disarm($('btn-wipe'));
      disarm($('btn-import-apply'));
    });
    onClick('btn-export', exportMarks, 'data-note');
    onClick('btn-import', () => toggleImport($('import-panel').hidden));
    onClick('btn-import-cancel', () => toggleImport(false));
    onClick('btn-import-apply', importMarks, 'data-note');
    $('import-text').addEventListener('input', () => {
      disarm($('btn-import-apply'));
      message('data-note', '');
    });
    onClick('btn-wipe', async (button) => {
      const { marks } = await chrome.storage.local.get({ marks: {} });
      const expected = JSON.stringify(marks);
      if (!confirmed(button, '再点一次清空', expected)) return;
      const saved = await chrome.runtime.sendMessage({ cmd: 'editMarks', action: 'wipe', expected });
      if (!saved?.ok) throw new Error(saved?.error || '清空失败，请重试');
      toggleImport(false);
      message('data-note', '已清空全部手动标记');
    }, 'data-note');
  }

  async function init() {
    const [settings, local, tabs] = await Promise.all([
      chrome.storage.sync.get(U.SETTINGS_DEFAULTS),
      chrome.storage.local.get({ popupTab: 'skip', marks: {} }),
      chrome.tabs.query({ active: true, currentWindow: true }),
    ]);
    tabId = tabs[0]?.id;
    canInject = /^https?:\/\/www\.bilibili\.com\//i.test(tabs[0]?.url || '');
    bindForm(settings);
    bindTabs(local.popupTab);
    bindActions();
    bindData(local.marks);
    await refreshState();
    const timer = setInterval(refreshState, 1000);
    window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  }

  init().catch(() => message('error-note', '初始化失败，请重新打开扩展。', true));
})();

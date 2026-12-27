/* popup/popup.js — 设置与当前页状态面板 */
(() => {
  'use strict';

  const U = globalThis.BiliOpedParse;
  if (!U) return;
  const DEFAULTS = U.SETTINGS_DEFAULTS;
  const formatTime = U.formatTime;

  const $ = (id) => document.getElementById(id);
  const BOOL_KEYS = ['enabled', 'autoSkipOp', 'autoSkipEd', 'preferManual', 'showPanel', 'showToast'];
  const NUMBER_KEYS = ['delaySec', 'fixedOpSec', 'fixedEdSec'];

  let tabId = null;
  let timer = 0;
  let wipeArmed = false;
  let armedTimer = 0;
  let injectTried = false;
  let activeVideo = '';

  function getSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(DEFAULTS, (res) => resolve({ ...DEFAULTS, ...(res || {}) }));
    });
  }

  function getMarks() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ marks: {} }, (res) => resolve((res && res.marks) || {}));
    });
  }

  function fillForm(settings) {
    for (const key of BOOL_KEYS) $(key).checked = !!settings[key];
    $('enabled').checked = !!(settings.enabled && settings.autoSkip);
    for (const key of NUMBER_KEYS) $(key).value = String(Number(settings[key]) || 0);
    $('edAction').value = settings.edAction || 'jump';
    $('ugcChapters').value = settings.ugcChapters || 'suggest';
    $('ugcFingerprint').value = settings.ugcFingerprint || 'off';
  }

  function bindForm() {
    for (const key of BOOL_KEYS) {
      $(key).addEventListener('change', () => {
        // 兼容旧版单独保存的 autoSkip，把它和总开关合并到同一处操作。
        const value = $(key).checked;
        chrome.storage.sync.set(key === 'enabled' ? { enabled: value, autoSkip: value } : { [key]: value });
        if (key === 'enabled' && $(key).checked) refreshState();
      });
    }
    for (const key of NUMBER_KEYS) {
      $(key).addEventListener('change', () => {
        const value = Math.max(0, Math.min(600, Math.round(Number($(key).value) || 0)));
        $(key).value = String(value);
        chrome.storage.sync.set({ [key]: value });
      });
    }
    for (const key of ['edAction', 'ugcChapters', 'ugcFingerprint']) {
      $(key).addEventListener('change', () => chrome.storage.sync.set({ [key]: $(key).value }));
    }
  }

  /* ------------------------------ 状态 ------------------------------ */

  function setButtons(enabled) {
    $('btn-skip-op').disabled = !enabled;
    $('btn-skip-ed').disabled = !enabled;
    $('btn-clear').disabled = !enabled;
    $('btn-toggle').disabled = !enabled;
    // 「重新识别」永远可点：它同时负责给没注入内容脚本的标签页补注入
    $('btn-rescan').disabled = false;
  }

  function renderLearning(state) {
    const id = state?.media?.kind === 'video' ? state.media.id : '';
    if (id !== activeVideo) {
      activeVideo = id;
      $('fp-alias').value = state?.fpAlias || '';
      $('fp-note').textContent = '';
    }
    $('fp-group').hidden = !id;
    const enabled = $('ugcFingerprint').value !== 'off';
    const waiting = !id ? '请在普通投稿页开启学习' : state.disabled || !$('enabled').checked ?
      '已暂停学习' : state.duration && state.duration < 60 ? '不足 60 秒的投稿不参与学习' :
        state.error || '等待播放和可用的音视频信号';
    $('fp-status').textContent = enabled ? state?.fpStatus || waiting : '';
  }

  async function saveAlias() {
    if (!activeVideo) return;
    const name = $('fp-alias').value.trim();
    if (name && !/^[\p{Script=Han}a-zA-Z0-9 _-]{1,32}$/u.test(name)) {
      $('fp-note').textContent = '请使用中文、字母、数字、空格、短横线或下划线';
      return;
    }
    const id = activeVideo;
    const { fpAliases } = await chrome.storage.local.get({ fpAliases: {} });
    if (name) fpAliases[id] = name;
    else delete fpAliases[id];
    await chrome.storage.local.set({ fpAliases });
    $('fp-note').textContent = name ? '已保存，之后采集的指纹会进入此系列' : '已恢复自动分组';
  }

  async function clearLearning() {
    const button = $('fp-clear');
    if (!button.classList.contains('armed')) {
      button.classList.add('armed');
      button.textContent = '再点一次清空，保留手动标记';
      setTimeout(() => {
        button.classList.remove('armed');
        button.textContent = '关闭并清空本地指纹';
      }, 3500);
      return;
    }
    button.classList.remove('armed');
    button.textContent = '关闭并清空本地指纹';
    try {
      await chrome.storage.sync.set({ ugcFingerprint: 'off' });
      $('ugcFingerprint').value = 'off';
      const result = await chrome.runtime.sendMessage({ cmd: 'fp', action: 'clear' });
      $('fp-note').textContent = result?.ok ? '指纹已清空，手动标记和系列名已保留' : '未能清空指纹，请重试';
    } catch {
      $('fp-note').textContent = '未能清空指纹，请重试';
    }
  }

  function renderEmpty(message) {
    renderLearning(null);
    $('state-media').textContent = message;
    $('state-segments').textContent = '—';
    $('state-time').textContent = '—';
    $('state-note').textContent = '';
    $('state-note').classList.remove('warn');
    setButtons(false);
  }

  function renderState(state) {
    if (!state || !state.media) {
      renderEmpty('未识别页面');
      return;
    }
    renderLearning(state);
    $('state-media').textContent = state.media.label || '—';

    $('btn-toggle').textContent = state.disabled ? '启用本视频' : '禁用本视频';

    const parts = [];
    for (const seg of state.segments || []) {
      const label = seg.type === 'op' ? 'OP' : 'ED';
      const src = U.SOURCE_LABEL[seg.src] || '';
      parts.push(`${label} ${formatTime(seg.from)}–${formatTime(seg.to)}${src ? `（${src}）` : ''}`);
    }
    $('state-segments').textContent = state.disabled
      ? '已禁用'
      : parts.length
        ? parts.join('  ')
        : state.loading
          ? '识别中…'
          : '无区间';
    $('state-time').textContent = `${formatTime(state.time)} / ${formatTime(state.duration)}`;

    const note = $('state-note');
    const message = state.error || state.hint || '';
    note.textContent = message;
    note.classList.toggle('warn', !!state.error);

    setButtons(!!state.media.key);
    for (const type of ['op', 'ed']) {
      $('btn-skip-' + type).disabled = !state.segments?.some((seg) => seg.type === type);
    }
  }

  function askContentScript() {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, { cmd: 'getState' }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) resolve(null);
        else resolve(resp.state);
      });
    });
  }

  /** 让后台给当前标签页补注入内容脚本（页面在扩展加载之前就打开过时用） */
  function ensureInjected() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ cmd: 'ensureInjected', tabId }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  async function refreshState() {
    if (!tabId) {
      renderEmpty('无法读取当前标签页');
      return;
    }

    let state = await askContentScript();
    if (!state && !injectTried) {
      injectTried = true;
      renderEmpty('正在为当前页面启用扩展…');
      await ensureInjected();
      await new Promise((r) => setTimeout(r, 250));
      state = await askContentScript();
    }

    if (!state) {
      renderEmpty('请打开 B 站视频 / 番剧页面');
      return;
    }
    renderState(state);
  }

  /* ------------------------------ 数据 ------------------------------ */

  async function refreshCount() {
    const marks = await getMarks();
    const keys = Object.keys(marks);
    $('mark-count').textContent = `${keys.length} 条`;
    return marks;
  }

  async function exportMarks() {
    const marks = await refreshCount();
    const json = JSON.stringify(marks, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      $('data-note').textContent = `已复制 ${Object.keys(marks).length} 条标记到剪贴板`;
    } catch (err) {
      $('data-note').textContent = `复制失败：${(err && err.message) || err}`;
    }
  }

  function armWipe() {
    const btn = $('btn-wipe');
    if (!wipeArmed) {
      wipeArmed = true;
      btn.classList.add('armed');
      btn.textContent = '再点一次清空';
      clearTimeout(armedTimer);
      armedTimer = setTimeout(() => {
        wipeArmed = false;
        btn.classList.remove('armed');
        btn.textContent = '全部清空';
      }, 3200);
      return;
    }
    wipeArmed = false;
    clearTimeout(armedTimer);
    btn.classList.remove('armed');
    btn.textContent = '全部清空';
    chrome.storage.local.set({ marks: {} }, async () => {
      await refreshCount();
      $('data-note').textContent = '已清空全部手动标记';
    });
  }

  /* ------------------------------ 启动 ------------------------------ */

  async function init() {
    const settings = await getSettings();
    fillForm(settings);
    bindForm();
    await refreshCount();

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tabs && tabs[0] ? tabs[0].id : null;

    $('btn-skip-op').addEventListener('click', () => {
      if (tabId) chrome.tabs.sendMessage(tabId, { cmd: 'skip', type: 'op' }, () => void chrome.runtime.lastError);
    });
    $('btn-skip-ed').addEventListener('click', () => {
      if (tabId) chrome.tabs.sendMessage(tabId, { cmd: 'skip', type: 'ed' }, () => void chrome.runtime.lastError);
    });
    $('btn-clear').addEventListener('click', () => {
      if (!tabId) return;
      chrome.tabs.sendMessage(tabId, { cmd: 'clearMarks' }, () => {
        void chrome.runtime.lastError;
        setTimeout(refreshState, 500);
      });
    });
    $('btn-toggle').addEventListener('click', () => {
      if (!tabId) return;
      chrome.tabs.sendMessage(tabId, { cmd: 'toggleDisabled' }, () => {
        void chrome.runtime.lastError;
        setTimeout(refreshState, 500);
      });
    });
    $('btn-rescan').addEventListener('click', async () => {
      if (!tabId) return;
      await ensureInjected();
      chrome.tabs.sendMessage(tabId, { cmd: 'rescan' }, () => {
        void chrome.runtime.lastError;
        setTimeout(refreshState, 400);
      });
    });
    $('btn-export').addEventListener('click', exportMarks);
    $('btn-wipe').addEventListener('click', armWipe);
    $('fp-clear').addEventListener('click', clearLearning);
    $('fp-save').addEventListener('click', () => saveAlias().catch(() => {
      $('fp-note').textContent = '保存失败，请重试';
    }));

    refreshState();
    timer = setInterval(refreshState, 1000);
    window.addEventListener('unload', () => clearInterval(timer));
  }

  document.addEventListener('DOMContentLoaded', init);
})();

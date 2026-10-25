/* content/content.js — 隔离世界：识别、跳过引擎、悬浮面板、热键
 * 依赖 lib/parse.js（globalThis.BiliOpedParse）与 content/main-world.js（DOM 桥）
 */
(() => {
  'use strict';

  // 心跳：扩展被重新加载/更新后，旧脚本的 chrome.* 会失效（Extension context invalidated），
  // 但它仍会占着标记，导致新脚本不注入、设置改不动。用「心跳是否新鲜」判断旧实例是否还活着。
  const HEARTBEAT_MS = 4000;
  const alive =
    window.__BILI_OPED_CONTENT__ &&
    !window.__BILI_OPED_DEAD__ &&
    Date.now() - (window.__BILI_OPED_PING__ || 0) < HEARTBEAT_MS;
  if (alive) return;

  window.__BILI_OPED_CONTENT__ = true;
  window.__BILI_OPED_DEAD__ = false;
  window.__BILI_OPED_PING__ = Date.now();

  // 代号：新实例注入后，旧实例在下一个 tick 自己退场，避免两个面板同时跑
  const myGen = (window.__BILI_OPED_GEN__ || 0) + 1;
  window.__BILI_OPED_GEN__ = myGen;

  const U = globalThis.BiliOpedParse;
  if (!U) {
    console.warn('[OP/ED] lib/parse.js 未加载');
    window.__BILI_OPED_CONTENT__ = false;
    return;
  }
  const { SETTINGS_DEFAULTS, TYPE_LABEL, SOURCE_LABEL, parseMedia, formatTime, describeMedia, normalizeRange } = U;

  const BRIDGE_ID = 'bili-oped-bridge';
  const HOST_ID = 'bili-oped-host';

  const timers = [];
  let tornDown = false;

  function every(ms, fn) {
    const id = setInterval(fn, ms);
    timers.push(id);
    return id;
  }

  function contextAlive() {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (err) {
      return false;
    }
  }

  /** 扩展上下文没了就自己收摊，把标记清掉，让新注入的脚本能接管 */
  function teardown() {
    if (tornDown) return;
    tornDown = true;
    for (const id of timers) clearInterval(id);
    timers.length = 0;
    if (host && host.parentNode) host.remove();
    // 只有自己还是当前实例时才清共享标记，别把新实例标记成「已死」
    if (window.__BILI_OPED_GEN__ === myGen) {
      window.__BILI_OPED_CONTENT__ = false;
      window.__BILI_OPED_DEAD__ = true;
      window.__BILI_OPED_PING__ = 0;
    }
  }

  let settings = { ...SETTINGS_DEFAULTS };
  let marks = {};
  let disabledMap = {};
  let media = null;
  let info = {};
  let official = [];
  let seriesKey = '';
  let segments = [];
  const handled = new Set();
  const pending = { op: null, ed: null };
  let duration = 0;
  let loading = false;
  let fetchSeq = 0;
  let bridgeSeq = 0;
  let lastHref = location.href;
  let collapsed = false;
  let host = null;
  let shadow = null;
  let els = {};
  let toastTimer = 0;

  /* ----------------------------- 基础工具 ----------------------------- */

  function getVideo() {
    const selectors = [
      '.bpx-player-video-wrap video',
      '#bilibili-player-video-wrap video',
      '#bilibili-player video',
      '.bpx-player-container video',
      'video',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function notify(text) {
    if (!settings.showToast || !els.toast) return;
    els.toast.textContent = text;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 1900);
  }

  function sendMessage(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp);
        });
      } catch (err) {
        resolve({ ok: false, error: String((err && err.message) || err) });
      }
    });
  }

  /* ------------------------------ 存储 ------------------------------- */

  function loadStorage() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(SETTINGS_DEFAULTS, (sync) => {
        settings = { ...SETTINGS_DEFAULTS, ...(sync || {}) };
        chrome.storage.local.get({ marks: {}, disabled: {} }, (local) => {
          marks = (local && local.marks) || {};
          disabledMap = (local && local.disabled) || {};
          resolve();
        });
      });
    });
  }

  function saveMarks(next, done) {
    marks = next;
    chrome.storage.local.set({ marks: next }, () => {
      refreshSegments();
      render();
      if (done) done();
    });
  }

  /** 兜底：即使 onChanged 没送到（旧上下文残留等），也定期把设置拉一遍 */
  function syncSettings() {
    try {
      chrome.storage.sync.get(SETTINGS_DEFAULTS, (res) => {
        if (chrome.runtime.lastError || !res) return;
        let changed = false;
        for (const key of Object.keys(SETTINGS_DEFAULTS)) {
          if (typeof res[key] !== 'undefined' && settings[key] !== res[key]) {
            settings[key] = res[key];
            changed = true;
          }
        }
        if (changed) {
          refreshSegments();
          render();
        }
      });
    } catch (err) {
      teardown();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      let touched = false;
      for (const key of Object.keys(changes)) {
        if (key in SETTINGS_DEFAULTS) {
          settings[key] = changes[key].newValue;
          touched = true;
        }
      }
      if (touched) {
        refreshSegments();
        render();
      }
    }
    if (area === 'local' && changes.marks) {
      marks = changes.marks.newValue || {};
      refreshSegments();
      render();
    }
    if (area === 'local' && changes.disabled) {
      disabledMap = changes.disabled.newValue || {};
      refreshSegments();
      render();
    }
  });

  /* ---------------------------- 媒体识别 ----------------------------- */

  function applyMedia(next) {
    media = next || { kind: 'other', id: '', page: 1, key: `page:${location.pathname}` };
    info = {};
    official = [];
    seriesKey = '';
    segments = [];
    handled.clear();
    pending.op = null;
    pending.ed = null;
    duration = 0;
    loading = false;
    fetchSeq += 1;
    render();
    requestSkip();
  }

  async function requestSkip() {
    if (!media || media.kind === 'other') return;
    const seq = ++fetchSeq;
    loading = true;
    render();

    const resp = await sendMessage({
      cmd: 'getSkip',
      media: { kind: media.kind, id: media.id, type: media.type, page: media.page },
    });
    if (seq !== fetchSeq) return;

    loading = false;
    if (resp && resp.ok) {
      info = resp;
      official = (resp.segments || [])
        .map((seg) => normalizeRange(seg, seg.type, 'official'))
        .filter(Boolean);
      seriesKey = resp.seriesKey || '';
      if (resp.duration) duration = resp.duration;
    } else {
      info = resp || { ok: false, error: '后台无响应' };
      official = [];
    }
    refreshSegments();
    render();
  }

  function watchUrl() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const next = parseMedia(location.href);
    const nextKey = next ? next.key : `page:${location.pathname}`;
    if (media && media.key === nextKey) return;
    applyMedia(next);
  }

  /* ---------------------------- 区间计算 ----------------------------- */

  function refreshSegments() {
    if (media && disabledMap[media.key]) {
      segments = [];
      return;
    }
    const localEntry = (media && marks[media.key]) || {};
    const seriesEntry = seriesKey ? marks[seriesKey] || {} : {};
    const out = [];

    for (const type of ['op', 'ed']) {
      const mine = normalizeRange(localEntry[type], type, 'manual');
      const inherited = normalizeRange(seriesEntry[type], type, 'series');
      const fromOfficial = official.find((seg) => seg.type === type) || null;

      let chosen = null;
      if (settings.preferManual) chosen = mine || fromOfficial || inherited;
      else chosen = fromOfficial || mine || inherited;

      if (!chosen) {
        if (type === 'op' && settings.fixedOpSec > 0) {
          chosen = { type, from: 0, to: settings.fixedOpSec, src: 'fixed' };
        }
        if (type === 'ed' && settings.fixedEdSec > 0 && duration > settings.fixedEdSec + 5) {
          chosen = { type, from: duration - settings.fixedEdSec, to: duration, src: 'fixed' };
        }
      }

      if (chosen && chosen.to > chosen.from + 1) out.push(chosen);
    }

    segments = out;
  }

  function findSegment(type) {
    return segments.find((seg) => seg.type === type) || null;
  }

  function isDisabled() {
    return !!(media && disabledMap[media.key]);
  }

  /* ---------------------------- 跳过执行 ----------------------------- */

  function bridge(op, arg) {
    const node = document.getElementById(BRIDGE_ID);
    const video = getVideo();
    if (!node) {
      if (op === 'seek' && video) safeSetTime(video, arg);
      if (op === 'pause' && video) video.pause();
      return;
    }
    const nonce = String(++bridgeSeq);
    node.setAttribute('data-cmd', `${op}|${Number(arg) || 0}|${nonce}`);
    if (op !== 'seek') return;
    setTimeout(() => {
      const ack = node.getAttribute('data-ack') || '';
      if (!ack.startsWith(`${nonce}|`) || ack.endsWith('|none')) {
        if (video) safeSetTime(video, arg);
      }
    }, 320);
  }

  function safeSetTime(video, time) {
    try {
      video.currentTime = Math.max(0, time);
    } catch (err) {
      /* ignore */
    }
  }

  function runSkip(seg, auto) {
    const video = getVideo();

    if (auto && seg.type === 'ed' && settings.edAction === 'pause') {
      bridge('pause', 0);
      notify('已停在片尾');
      return;
    }
    if (auto && seg.type === 'ed' && settings.edAction === 'next') {
      bridge('next', 0);
      notify('已切到下一集');
      return;
    }

    let target = seg.to;
    const total = video && Number.isFinite(video.duration) ? video.duration : 0;
    if (total > 0) target = Math.min(target, Math.max(0, total - 0.15));

    seekWithRetry(target, 0);

    if (auto) notify(`已跳过${TYPE_LABEL[seg.type]}`);
  }

  /** 播放器偶尔会吞掉「上一次 seek 还没落定」时的跳转，这里做两次补发 */
  function seekWithRetry(target, attempt) {
    bridge('seek', target);
    if (attempt >= 2) return;
    setTimeout(() => {
      const video = getVideo();
      if (!video || video.ended) return;
      if (video.currentTime >= target - 1.5) return;
      seekWithRetry(target, attempt + 1);
    }, 700);
  }

  function manualSkip(type) {
    if (isDisabled()) {
      notify('本视频已禁用跳过，点面板右上「启用」恢复');
      return;
    }
    const seg = findSegment(type);
    if (!seg) {
      notify(`没有${TYPE_LABEL[type]}区间`);
      return;
    }
    runSkip(seg, false);
  }

  function tick() {
    if (window.__BILI_OPED_GEN__ !== myGen || !contextAlive()) {
      teardown();
      return;
    }
    window.__BILI_OPED_PING__ = Date.now();

    const video = getVideo();
    if (!video) return;

    const total = video.duration;
    if (Number.isFinite(total) && total > 0 && Math.abs(total - duration) > 0.5) {
      duration = total;
      refreshSegments();
      render();
    }

    if (!settings.enabled || !settings.autoSkip) return;

    const time = video.currentTime;
    for (const seg of segments) {
      if (seg.type === 'op' && !settings.autoSkipOp) continue;
      if (seg.type === 'ed' && !settings.autoSkipEd) continue;
      if (time < seg.from) continue;
      if (time > seg.to - 0.3) continue;
      if (time < seg.from + (settings.delaySec || 0)) continue;

      const handleKey = `${seg.type}|${seg.from.toFixed(1)}|${seg.to.toFixed(1)}`;
      if (handled.has(handleKey)) continue;
      handled.add(handleKey);
      runSkip(seg, true);
    }
  }

  /* ---------------------------- 手动标记 ----------------------------- */

  function mark(type, edge) {
    if (!media || media.kind === 'other') {
      notify('当前页面无法标记');
      return;
    }
    const video = getVideo();
    if (!video) {
      notify('还没找到播放器');
      return;
    }
    const time = Math.round(video.currentTime * 10) / 10;

    if (edge === 'from') {
      pending[type] = time;
      notify(`${TYPE_LABEL[type]}起点 ${formatTime(time)}，到终点后点「止」`);
      render();
      return;
    }

    const from = pending[type];
    if (from == null) {
      notify('先点「起」记录开始位置');
      return;
    }
    if (time <= from + 1) {
      notify('终点必须比起点晚 1 秒以上');
      return;
    }
    const next = { ...marks };
    const entry = { ...(next[media.key] || {}) };
    entry[type] = { from, to: time, at: Date.now() };
    next[media.key] = entry;
    pending[type] = null;
    saveMarks(next, () => notify(`已保存${TYPE_LABEL[type]} ${formatTime(from)} – ${formatTime(time)}`));
  }

  function clearMark(type) {
    if (!media || !marks[media.key] || !marks[media.key][type]) return;
    const next = { ...marks };
    const entry = { ...next[media.key] };
    delete entry[type];
    if (entry.op || entry.ed) next[media.key] = entry;
    else delete next[media.key];
    saveMarks(next, () => notify(`已清除${TYPE_LABEL[type]} 标记`));
  }

  function clearAllMarks() {
    if (!media) return;
    const hasManual = !!marks[media.key];
    const hasSeries = !!(seriesKey && marks[seriesKey]);
    if (!hasManual && !hasSeries) {
      notify(isDisabled() ? '本视频已禁用跳过' : '本视频没有手动标记');
      return;
    }

    const next = { ...marks };
    if (hasManual) delete next[media.key];
    if (hasSeries) delete next[seriesKey];
    marks = next;

    // 先算出清完之后到底还有没有区间，把结果直接告诉用户，避免「点了没反应」的错觉
    refreshSegments();
    const remain = segments.length ? `，改用${SOURCE_LABEL[segments[0].src] || '其他'}数据` : '';
    const what = hasManual && hasSeries ? '手动标记和本季规则' : hasSeries ? '本季规则' : '手动标记';

    chrome.storage.local.set({ marks: next }, () => {
      render();
      notify(`已清除${what}${remain}`);
    });
  }

  function toggleDisabled() {
    if (!media) return;
    const next = { ...disabledMap };
    const turningOff = !next[media.key];
    if (turningOff) next[media.key] = true;
    else delete next[media.key];
    disabledMap = next;
    chrome.storage.local.set({ disabled: next }, () => {
      refreshSegments();
      render();
      notify(turningOff ? '本视频已禁用 OP/ED 跳过' : '已恢复本视频的 OP/ED 跳过');
    });
  }

  function applyToSeries() {
    if (!seriesKey) {
      notify('这一集没有可套用的季');
      return;
    }
    const entry = marks[media.key];
    if (!entry || (!entry.op && !entry.ed)) {
      notify('先给本集做一次手动标记');
      return;
    }
    const next = { ...marks, [seriesKey]: { ...entry } };
    saveMarks(next, () => notify('已套用到本季全部剧集'));
  }

  /* ------------------------------ 面板 ------------------------------- */

  const PANEL_CSS = `
:host { all: initial; }
* { box-sizing: border-box; margin: 0; padding: 0; }
.wrap {
  font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color: #e8eaf0;
  -webkit-font-smoothing: antialiased;
}
.card {
  width: 254px;
  padding: 10px;
  border-radius: 14px;
  background: linear-gradient(158deg, rgba(33, 35, 42, .95), rgba(19, 20, 24, .95));
  border: 1px solid rgba(255, 255, 255, .09);
  box-shadow: 0 16px 40px rgba(0, 0, 0, .5), inset 0 1px 0 rgba(255, 255, 255, .05);
  backdrop-filter: blur(14px) saturate(150%);
  user-select: none;
  transition: opacity .18s ease;
}
.card.off { opacity: .62; }
.head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.badge {
  width: 20px; height: 20px; border-radius: 6px; flex: 0 0 auto;
  background: linear-gradient(135deg, #fb7299, #ff9dbd);
  color: #fff; font-size: 9px; font-weight: 700;
  display: flex; align-items: center; justify-content: center; letter-spacing: .3px;
}
.title { font-size: 12px; font-weight: 600; letter-spacing: .2px; }
.grow { flex: 1; }
.icon {
  width: 20px; height: 20px; flex: 0 0 auto; border: 0; border-radius: 6px;
  background: rgba(255, 255, 255, .07); color: #cbd0da; cursor: pointer;
  font-size: 12px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.icon:hover { background: rgba(255, 255, 255, .16); color: #fff; }
.seg {
  display: flex; align-items: center; gap: 6px;
  padding: 6px; margin-bottom: 6px; border-radius: 9px;
  background: rgba(255, 255, 255, .045);
}
.tag { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 5px; letter-spacing: .5px; flex: 0 0 auto; }
.tag.op { background: rgba(251, 114, 153, .18); color: #ff9dba; }
.tag.ed { background: rgba(107, 167, 255, .16); color: #9cc4ff; }
.range { flex: 1; font-size: 11px; color: #b9bfcc; font-variant-numeric: tabular-nums; }
.range.hit { color: #ffd479; }
.range.none { color: #737a86; }
.mini {
  border: 1px solid rgba(255, 255, 255, .1); background: rgba(255, 255, 255, .06);
  color: #e8eaf0; border-radius: 7px; padding: 3px 8px; font-size: 11px;
  cursor: pointer; flex: 0 0 auto;
}
.mini:hover:not(:disabled) { background: rgba(251, 114, 153, .24); border-color: rgba(251, 114, 153, .55); }
.mini:disabled { opacity: .32; cursor: default; }
.mini.ghost {
  background: transparent; border-color: rgba(255, 255, 255, .14); color: #9aa1ad;
  padding: 2px 7px; font-size: 10px;
}
.mini.ghost:hover { color: #fff; border-color: rgba(251, 114, 153, .5); background: rgba(251, 114, 153, .14); }
.mini.ghost.on { color: #ffd479; border-color: rgba(255, 212, 121, .5); background: rgba(255, 212, 121, .12); }
.mark { padding: 7px; border-radius: 9px; background: rgba(255, 255, 255, .028); border: 1px dashed rgba(255, 255, 255, .09); }
.label { font-size: 10px; color: #8b909c; letter-spacing: .5px; }
.btns { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-top: 6px; }
.btns .mini { padding: 4px 0; font-size: 10px; text-align: center; }
.foot { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 10px; color: #858b98; }
.foot .link { background: none; border: 0; padding: 0; color: #8b909c; font-size: 10px; cursor: pointer; text-decoration: underline; }
.foot .link:hover { color: #ff9dba; }
.hint {
  display: grid; grid-template-columns: 1fr 1fr; gap: 4px 6px;
  margin-top: 8px; font-size: 10px; color: #6d7481;
}
.hint span { display: inline-flex; align-items: center; gap: 2px; white-space: nowrap; }
kbd {
  font: 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 1px 4px; border-radius: 4px;
  background: rgba(255, 255, 255, .08); border: 1px solid rgba(255, 255, 255, .1); color: #c7ccd6;
}
.pill {
  display: flex; align-items: center; gap: 7px; padding: 7px 12px 7px 8px;
  border-radius: 999px; border: 1px solid rgba(255, 255, 255, .1);
  background: rgba(20, 21, 25, .88); color: #e8eaf0; font-size: 11px;
  cursor: pointer; box-shadow: 0 8px 22px rgba(0, 0, 0, .42); backdrop-filter: blur(10px);
}
.pill:hover { border-color: rgba(251, 114, 153, .55); }
.toast {
  position: absolute; right: 0; bottom: calc(100% + 8px);
  padding: 8px 14px;
  border-radius: 999px; background: rgba(18, 19, 23, .92); color: #fff;
  font: 12px/1 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
  border: 1px solid rgba(251, 114, 153, .45);
  box-shadow: 0 10px 26px rgba(0, 0, 0, .45);
  opacity: 0; transform: translateY(6px); pointer-events: none;
  transition: opacity .18s ease, transform .18s ease;
  white-space: nowrap;
}
.toast.show { opacity: 1; transform: translateY(0); }
`;

  const PANEL_HTML = `
<style>${PANEL_CSS}</style>
<div class="wrap">
  <button class="pill" id="pill" style="display:none">
    <span class="badge">OP</span><span>OP/ED</span>
  </button>
  <div class="card" id="card">
    <div class="head">
      <span class="badge">OP</span>
      <span class="title">OP / ED 跳过</span>
      <span class="grow"></span>
      <button class="mini ghost" id="toggle" title="本视频不跳过 OP/ED">禁用</button>
      <button class="icon" id="collapse" title="收起面板">–</button>
    </div>

    <div class="seg">
      <span class="tag op">OP</span>
      <span class="range none" id="range-op">识别中…</span>
      <button class="mini" id="skip-op" disabled>跳过</button>
      <button class="icon" id="del-op" title="清除手动标记" style="display:none">✕</button>
    </div>

    <div class="seg">
      <span class="tag ed">ED</span>
      <span class="range none" id="range-ed">识别中…</span>
      <button class="mini" id="skip-ed" disabled>跳过</button>
      <button class="icon" id="del-ed" title="清除手动标记" style="display:none">✕</button>
    </div>

    <div class="mark">
      <span class="label" id="mark-label">手动标记（按当前播放位置）</span>
      <div class="btns">
        <button class="mini" data-mark="op-from">OP 起</button>
        <button class="mini" data-mark="op-to">OP 止</button>
        <button class="mini" data-mark="ed-from">ED 起</button>
        <button class="mini" data-mark="ed-to">ED 止</button>
      </div>
    </div>

    <div class="foot">
      <span id="status">—</span>
      <span class="grow"></span>
      <button class="link" id="series" style="display:none">套用到本季</button>
      <button class="link" id="clear">清除标记</button>
    </div>

    <div class="hint">
      <span><kbd>Alt</kbd>+<kbd>O</kbd> 跳 OP</span>
      <span><kbd>Alt</kbd>+<kbd>E</kbd> 跳 ED</span>
      <span><kbd>Alt</kbd>+<kbd>P</kbd> 面板</span>
      <span><kbd>Alt</kbd>+<kbd>1</kbd>~<kbd>4</kbd> 标记</span>
    </div>
  </div>
  <div class="toast" id="toast"></div>
</div>
`;

  function buildUI() {
    // 旧实例可能留下一个面板（扩展重载后它的 chrome.* 已失效），先清掉再重建
    const stale = document.getElementById(HOST_ID);
    if (stale) stale.remove();

    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText =
      'position:fixed;right:16px;bottom:96px;z-index:2147483647;display:block;pointer-events:auto;';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = PANEL_HTML;
    (document.body || document.documentElement).appendChild(host);

    const byId = (id) => shadow.getElementById(id);
    els = {
      card: byId('card'),
      pill: byId('pill'),
      toast: byId('toast'),
      status: byId('status'),
      rangeOp: byId('range-op'),
      rangeEd: byId('range-ed'),
      skipOp: byId('skip-op'),
      skipEd: byId('skip-ed'),
      delOp: byId('del-op'),
      delEd: byId('del-ed'),
      series: byId('series'),
      toggle: byId('toggle'),
      markLabel: byId('mark-label'),
    };

    els.toggle.addEventListener('click', toggleDisabled);

    byId('collapse').addEventListener('click', () => {
      collapsed = true;
      render();
    });
    els.pill.addEventListener('click', () => {
      collapsed = false;
      render();
    });
    els.skipOp.addEventListener('click', () => manualSkip('op'));
    els.skipEd.addEventListener('click', () => manualSkip('ed'));
    els.delOp.addEventListener('click', () => clearMark('op'));
    els.delEd.addEventListener('click', () => clearMark('ed'));
    byId('clear').addEventListener('click', clearAllMarks);
    els.series.addEventListener('click', applyToSeries);

    shadow.querySelectorAll('[data-mark]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [type, edge] = String(btn.dataset.mark).split('-');
        mark(type, edge);
      });
    });
  }

  function sourceOf(type) {
    const seg = findSegment(type);
    if (!seg) return '';
    return SOURCE_LABEL[seg.src] || '';
  }

  function render() {
    if (!host || !els.card) return;
    // host 常驻：面板关掉时它还要承载 toast
    host.style.display = 'block';

    const panelOn = !!settings.showPanel;
    els.card.style.display = panelOn && !collapsed ? 'block' : 'none';
    els.pill.style.display = panelOn && collapsed ? 'flex' : 'none';

    const off = isDisabled();
    els.card.classList.toggle('off', !settings.enabled);
    if (els.toggle) {
      els.toggle.textContent = off ? '启用' : '禁用';
      els.toggle.classList.toggle('on', off);
      els.toggle.title = off ? '恢复本视频的 OP/ED 跳过' : '本视频不跳过 OP/ED';
    }

    for (const type of ['op', 'ed']) {
      const seg = findSegment(type);
      const rangeEl = type === 'op' ? els.rangeOp : els.rangeEd;
      const skipEl = type === 'op' ? els.skipOp : els.skipEd;
      const delEl = type === 'op' ? els.delOp : els.delEd;

      if (seg) {
        const src = SOURCE_LABEL[seg.src] || '';
        rangeEl.textContent = `${formatTime(seg.from)} – ${formatTime(seg.to)} · ${src}`;
        rangeEl.classList.remove('none');
        skipEl.disabled = false;
        delEl.style.display = seg.src === 'manual' ? 'flex' : 'none';
      } else {
        rangeEl.textContent = off ? '已禁用' : loading ? '识别中…' : '无区间';
        rangeEl.classList.add('none');
        skipEl.disabled = true;
        delEl.style.display = 'none';
      }
    }

    if (pending.op != null) {
      els.markLabel.textContent = `OP 起点 ${formatTime(pending.op)} · 到终点后点「OP 止」`;
    } else if (pending.ed != null) {
      els.markLabel.textContent = `ED 起点 ${formatTime(pending.ed)} · 到终点后点「ED 止」`;
    } else {
      els.markLabel.textContent = '手动标记（按当前播放位置）';
    }

    els.series.style.display = seriesKey && media && marks[media.key] ? 'inline' : 'none';
    renderLive();
  }

  function renderLive() {
    if (!els.status) return;
    if (window.__BILI_OPED_GEN__ !== myGen || !contextAlive()) {
      teardown();
      return;
    }
    const video = getVideo();
    const time = video ? video.currentTime : 0;
    const total = video && Number.isFinite(video.duration) ? video.duration : duration;

    let suffix;
    if (pending.op != null) suffix = `OP 起点 ${formatTime(pending.op)}`;
    else if (pending.ed != null) suffix = `ED 起点 ${formatTime(pending.ed)}`;
    else if (!settings.enabled) suffix = '已暂停';
    else if (loading) suffix = '识别中…';
    else if (isDisabled()) suffix = '已禁用';
    else if (!segments.length) suffix = info && info.error ? '识别失败' : '无分段数据';
    else {
      const names = [];
      for (const seg of segments) {
        const name = SOURCE_LABEL[seg.src] || '';
        if (name && !names.includes(name)) names.push(name);
      }
      suffix = names.join(' + ') || '已就绪';
    }

    els.status.textContent = `${formatTime(time)} / ${formatTime(total)} · ${suffix}`;

    for (const type of ['op', 'ed']) {
      const seg = findSegment(type);
      const rangeEl = type === 'op' ? els.rangeOp : els.rangeEd;
      if (!rangeEl || rangeEl.classList.contains('none')) continue;
      const inside = seg && video && time >= seg.from && time <= seg.to;
      rangeEl.classList.toggle('hit', !!inside);
    }
  }

  function relocate() {
    if (!host) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const parent = fs || document.body || document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  /* ------------------------------ 热键 ------------------------------- */

  function isTyping(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.repeat || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (isTyping(event.target) || isTyping(document.activeElement)) return;
      const key = String(event.key || '').toLowerCase();

      if (key === 'o') {
        event.preventDefault();
        manualSkip('op');
      } else if (key === 'e') {
        event.preventDefault();
        manualSkip('ed');
      } else if (key === 'p') {
        event.preventDefault();
        collapsed = !collapsed;
        render();
      } else if (key === '1') {
        event.preventDefault();
        mark('op', 'from');
      } else if (key === '2') {
        event.preventDefault();
        mark('op', 'to');
      } else if (key === '3') {
        event.preventDefault();
        mark('ed', 'from');
      } else if (key === '4') {
        event.preventDefault();
        mark('ed', 'to');
      }
    },
    true
  );

  /* ---------------------------- 弹窗消息 ----------------------------- */

  function snapshot() {
    const video = getVideo();
    return {
      media: media ? { ...media, label: describeMedia(media) } : null,
      segments: segments.map((seg) => ({ ...seg })),
      officialCount: official.length,
      loading,
      error: info && info.error ? String(info.error) : '',
      hint: info && info.hint ? String(info.hint) : '',
      seriesKey,
      disabled: isDisabled(),
      duration: video && Number.isFinite(video.duration) ? video.duration : duration,
      time: video ? video.currentTime : 0,
      hasMark: !!(media && marks[media.key]),
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;
    switch (msg.cmd) {
      case 'getState':
        sendResponse({ ok: true, state: snapshot() });
        return undefined;
      case 'skip':
        manualSkip(msg.type === 'ed' ? 'ed' : 'op');
        sendResponse({ ok: true });
        return undefined;
      case 'clearMarks':
        clearAllMarks();
        sendResponse({ ok: true });
        return undefined;
      case 'toggleDisabled':
        toggleDisabled();
        sendResponse({ ok: true });
        return undefined;
      case 'rescan':
        applyMedia(parseMedia(location.href));
        sendResponse({ ok: true });
        return undefined;
      case 'toast':
        notify(String(msg.text || ''));
        sendResponse({ ok: true });
        return undefined;
      default:
        return undefined;
    }
  });

  /* ------------------------------ 启动 ------------------------------- */

  async function boot() {
    await loadStorage();
    buildUI();
    applyMedia(parseMedia(location.href));
    every(250, tick);
    every(800, watchUrl);
    every(500, renderLive);
    every(1500, relocate);
    every(1500, syncSettings);
    document.addEventListener('fullscreenchange', relocate, true);
    document.addEventListener('webkitfullscreenchange', relocate, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();

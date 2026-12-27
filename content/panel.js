/* 面板仅展示快照并上报用户操作，不持有播放器或识别状态。 */
(() => {
  'use strict';

  const { formatTime, SOURCE_LABEL } = globalThis.BiliOpedParse;
  const sourceLabel = (segment, scope) => segment.src === 'series' ? scope + '规则' : SOURCE_LABEL[segment.src];
  const PANEL_CSS = `
:host { all: initial; }
* { box-sizing: border-box; margin: 0; padding: 0; }
.wrap {
  font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color: #e8eaf0;
  -webkit-font-smoothing: antialiased;
}
.card {
  width: 268px; max-width: 100%; max-height: 100vh; overflow: auto; overscroll-behavior: contain;
  padding: 12px 12px 9px;
  border-radius: 15px;
  background: linear-gradient(152deg, rgba(36, 38, 46, .97), rgba(19, 20, 26, .97));
  border: 1px solid rgba(255, 255, 255, .12);
  box-shadow: 0 16px 40px rgba(0, 0, 0, .5), inset 0 1px 0 rgba(255, 255, 255, .05);
  backdrop-filter: blur(14px) saturate(150%);
  user-select: none;
  transition: opacity .18s ease;
}
.card, .pill { opacity: var(--panel-opacity, 1); }
.card.off { opacity: min(.62, var(--panel-opacity, 1)); }
.head { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; cursor: grab; }
.head, .pill { touch-action: none; user-select: none; }
.head:active, .pill:active { cursor: grabbing; }
.badge {
  width: 20px; height: 20px; border-radius: 6px; flex: 0 0 auto;
  background: linear-gradient(135deg, #fb7299, #ff9dbd);
  color: #fff; font-size: 9px; font-weight: 700;
  display: flex; align-items: center; justify-content: center; letter-spacing: .3px;
}
.title { font-size: 13px; font-weight: 600; letter-spacing: .2px; color: #fafbff; }
.grow { flex: 1; }
button { font-family: inherit; }
button:focus-visible { outline: 2px solid #ffacc5; outline-offset: 2px; }
.icon {
  width: 22px; height: 22px; flex: 0 0 auto; border: 0; border-radius: 6px;
  background: rgba(255, 255, 255, .055); color: #d0d5e1; cursor: pointer;
  font-size: 14px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.icon:hover { background: rgba(255, 255, 255, .16); color: #fff; }
.seg {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 7px; margin-bottom: 6px; border-radius: 9px;
  background: rgba(255, 255, 255, .055);
}
.tag { font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 5px; letter-spacing: .5px; flex: 0 0 auto; }
.tag.op { background: rgba(251, 114, 153, .18); color: #ff9dba; }
.tag.ed { background: rgba(107, 167, 255, .16); color: #9cc4ff; }
.range { flex: 1; font-size: 11px; color: #d5dae6; font-variant-numeric: tabular-nums; }
.range.hit { color: #ffd479; }
.range.none { color: #a0a7b6; }
.mini {
  border: 1px solid rgba(255, 255, 255, .1); background: rgba(255, 255, 255, .06);
  color: #e8eaf0; border-radius: 7px; padding: 3px 8px; font-size: 11px;
  cursor: pointer; flex: 0 0 auto;
}
.mini:hover:not(:disabled) { background: rgba(251, 114, 153, .24); border-color: rgba(251, 114, 153, .55); }
.mini:disabled { opacity: .44; cursor: default; }
.mini.ghost {
  background: transparent; border-color: rgba(255, 255, 255, .16); color: #bdc3d0;
  padding: 2px 7px; font-size: 11px;
}
.mini.ghost:hover { color: #fff; border-color: rgba(251, 114, 153, .5); background: rgba(251, 114, 153, .14); }
.mini.ghost.on { color: #ffd479; border-color: rgba(255, 212, 121, .5); background: rgba(255, 212, 121, .12); }
.foot { display: flex; align-items: center; gap: 8px; margin-top: 7px; font-size: 11px; color: #aeb6c6; }
.foot[hidden] { display:none; }
#status { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.foot .link { flex: none; background: none; border: 0; border-radius: 5px; padding: 3px 5px; color: #c8d0df; font-size: 11px; cursor: pointer; }
.foot .link:hover { color: #fff; background: rgba(255, 255, 255, .09); }
#details-toggle { display: flex; align-items: center; gap: 7px; color: #ffabc5; }
#details-toggle::after {
  content: ""; width: 5px; height: 5px; margin: 0 1px 3px 0;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
}
#details-toggle[aria-expanded="true"]::after { transform: rotate(225deg); margin: 3px 1px 0 0; }
#details { margin-top: 7px; padding: 10px 0 3px; border-top: 1px solid rgba(255, 255, 255, .1); }
.label { font-size: 11px; color: #d3d9e4; }
.btns { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; margin-top: 7px; }
.btns .mini { padding: 5px 0; font-size: 11px; text-align: center; }
.hint {
  display: grid; grid-template-columns: 1fr 1fr; gap: 6px;
  margin-top: 11px; font-size: 10px; color: #adb5c5;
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
  position: fixed; left: 50%; bottom: min(96px, 15vh); width: max-content; max-width: calc(100vw - 16px);
  display: flex; align-items: center; overflow-wrap: anywhere;
  padding: 8px 14px;
  border-radius: 999px; background: rgba(18, 19, 23, .92); color: #fff;
  font: 12px/1 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
  border: 1px solid rgba(251, 114, 153, .45);
  box-shadow: 0 10px 26px rgba(0, 0, 0, .45);
  opacity: 0; transform: translate(-50%, 6px); pointer-events: none;
  transition: opacity .18s ease, transform .18s ease;
}
.toast.show { opacity: 1; transform: translate(-50%, 0); }
.toast.show #undo { margin-left: 10px; color: #ffabc3; pointer-events: auto; }
`;

  const PANEL_HTML = `
<style>${PANEL_CSS}</style>
<div class="wrap">
  <button class="pill" id="pill" style="display:none" title="点击展开，拖动调整位置（Alt+P）">
    <span class="badge">OP</span><span>OP/ED</span>
  </button>
  <div class="card" id="card" style="display:none">
    <div class="head" id="head" title="拖动调整面板位置">
      <span class="badge" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
          <path d="M2 3.5v9L9 8zM8 3.5v9L15 8z"/>
        </svg>
      </span>
      <span class="title">OP / ED 跳过</span>
      <span class="grow"></span>
      <button class="mini ghost" id="toggle" title="本视频不跳过 OP/ED">禁用</button>
      <button class="icon" id="reset-position" title="重置面板位置" aria-label="重置面板位置">↺</button>
      <button class="icon" id="collapse" title="收起面板（Alt+P）" aria-label="收起面板">–</button>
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

    <div class="foot">
      <span id="status">—</span>
      <button class="link" id="details-toggle" aria-expanded="false" aria-controls="details"
        title="展开手动标记和快捷键" aria-label="展开手动标记和快捷键">标记</button>
    </div>

    <div id="details" hidden>
      <div class="mark">
        <span class="label" id="mark-label" aria-live="polite">按当前播放位置标记</span>
        <div class="btns">
          <button class="mini" data-mark="op-from">OP 起</button>
          <button class="mini" data-mark="op-to">OP 止</button>
          <button class="mini" data-mark="ed-from">ED 起</button>
          <button class="mini" data-mark="ed-to">ED 止</button>
        </div>
      </div>
      <div class="foot" id="mark-actions" hidden>
        <button class="link" id="series" style="display:none">套用到本季</button>
        <span class="grow"></span>
        <button class="link" id="clear" title="清除本集手动标记和已套用的本季规则">清除标记</button>
      </div>
      <div class="foot" id="legacy" hidden>
        <span>旧标记未启用</span><span class="grow"></span>
        <button class="link" id="restore">复制到本集</button>
      </div>
      <div class="hint">
        <span><kbd>Alt</kbd>+<kbd>O</kbd> 跳 OP</span>
        <span><kbd>Alt</kbd>+<kbd>E</kbd> 跳 ED</span>
        <span><kbd>Alt</kbd>+<kbd>P</kbd> 面板</span>
        <span><kbd>Alt</kbd>+<kbd>1</kbd>~<kbd>4</kbd> 标记</span>
      </div>
    </div>
  </div>
  <div class="toast" id="toast">
    <span id="notice" role="status"></span><button class="mini" id="undo" hidden disabled>撤销</button>
  </div>
</div>
`;

  class Panel {
    constructor(actions) {
      const id = 'bili-oped-host';
      document.getElementById(id)?.remove();
      this.host = document.createElement('div');
      this.host.id = id;
      this.host.style.cssText = 'position:fixed;width:max-content;max-width:100%;z-index:2147483647;display:block;pointer-events:auto;';
      const root = this.host.attachShadow({ mode: 'open' });
      root.innerHTML = PANEL_HTML;
      this.el = (key) => root.getElementById(key);
      this.savePosition = actions.savePosition;
      this.el('reset-position').addEventListener('click', () => this.commitPosition(null));
      this.el('details-toggle').addEventListener('click', () => {
        this.setDetails(this.el('details').hidden);
        this.place();
      });
      this.bindDrag(this.el('head'));
      this.bindDrag(this.el('pill'));
      for (const [key, fn] of Object.entries(actions)) {
        if (key === 'mark' || key === 'savePosition') continue;
        this.el(key).addEventListener('click', () => {
          if (this.shared && (key === 'clear' || key === 'series') && this.confirmAction !== key) {
            this.disarm();
            this.confirmAction = key;
            this.el(key).textContent = (key === 'clear' ? '确认清除' : '确认更新') + this.scope;
            this.confirmTimer = setTimeout(() => this.disarm(), 5000);
            return;
          }
          this.disarm();
          fn();
        });
      }
      root.querySelectorAll('[data-mark]').forEach((btn) => {
        btn.addEventListener('click', () => actions.mark(...btn.dataset.mark.split('-')));
      });
      this.mode = 'normal';
      this.layoutObserver = new MutationObserver(() => this.relocate());
      this.onResize = () => this.place();
      this.sizeObserver = new ResizeObserver(this.onResize);
      this.sizeObserver.observe(this.host);
      window.addEventListener('resize', this.onResize);
      this.relocate();
    }

    // 只监听播放器的形态和祖先的直接子节点，避免跟着每条弹幕刷新。
    watchPlayer() {
      this.player = document.querySelector('.bpx-player-container');
      this.layoutObserver.disconnect();
      if (!this.player) {
        this.layoutObserver.observe(document.documentElement, { childList: true, subtree: true });
        return;
      }
      this.layoutObserver.observe(this.player, { attributes: true, attributeFilter: ['data-screen'] });
      for (let node = this.player.parentElement; node; node = node.parentElement) {
        this.layoutObserver.observe(node, { childList: true });
      }
    }

    relocate() {
      const full = document.fullscreenElement || document.webkitFullscreenElement;
      const parent = full || document.body || document.documentElement;
      if (this.host.parentNode !== parent) {
        // 重挂载时浏览器可能把 lostpointercapture 发给 document。
        this.drag = null;
        parent.appendChild(this.host);
      }
      if (!this.player?.isConnected) this.watchPlayer();
      const screen = this.player?.dataset.screen?.toLowerCase();
      const mode = full || screen === 'web' || screen === 'full' ? 'full' : screen === 'mini' ? 'mini' : 'normal';
      if (mode === this.mode || mode !== 'normal') {
        clearTimeout(this.exitTimer);
        this.exitTimer = null;
        if (mode !== this.mode) {
          this.mode = mode;
          this.layout();
        }
      } else if (!this.exitTimer) {
        // 网页全屏切原生全屏或 SPA 重建容器时，短暂的普通态不应闪出卡片。
        this.exitTimer = setTimeout(() => {
          this.exitTimer = null;
          this.mode = 'normal'; // 宽屏仍使用普通布局。
          this.layout();
        }, 120);
      }
    }

    layout() {
      if (!this.settings) return;
      const { showPanel, autoCollapseFullscreen, hideInMini } = this.settings;
      const visible = showPanel && !(this.mode === 'mini' && hideInMini !== false);
      const temporary = this.mode === 'full' && autoCollapseFullscreen !== false;
      this.temporary = temporary ? this.temporary ?? true : null;
      if (!(this.temporary ?? this.collapsed)) this.revealMark = false;
      const collapsed = !this.revealMark && (this.temporary ?? this.collapsed);
      if (this.drag && (!visible || this.drag.pill !== collapsed)) this.drag = null;
      this.el('card').style.display = visible && !collapsed ? 'block' : 'none';
      this.el('pill').style.display = visible && collapsed ? 'flex' : 'none';
      this.place();
    }

    toggleTemporary() {
      if (this.revealMark) this.revealMark = false;
      else if (this.temporary != null) this.temporary = !this.temporary;
      else return false;
      this.layout();
      return true;
    }

    setDetails(open) {
      if (!open) this.disarm();
      const button = this.el('details-toggle');
      this.el('details').hidden = !open;
      button.textContent = open ? '收起' : '标记';
      button.title = (open ? '收起' : '展开') + '手动标记和快捷键';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-expanded', String(open));
    }

    // 相对位置基于可移动距离，拖到最右下角后换屏、展开或新增一行仍完全可见。
    bounds() {
      const view = document.documentElement;
      return {
        x: Math.max(0, view.clientWidth - this.host.offsetWidth),
        y: Math.max(0, view.clientHeight - this.host.offsetHeight),
      };
    }

    place() {
      if (this.drag || !this.settings) return;
      const { x, y } = this.bounds();
      const full = this.mode === 'full';
      const pos = this.position;
      this.host.style.left = Math.max(0, pos ? Math.round(x * pos.x) : x - (full ? 24 : 16)) + 'px';
      this.host.style.top = Math.max(0, pos ? Math.round(y * pos.y) : y - (full ? 84 : 96)) + 'px';
    }

    commitPosition(pos) {
      this.position = pos;
      this.place();
      this.savePosition(pos);
    }

    bindDrag(handle) {
      let suppressClick = false;
      handle.addEventListener('click', (event) => {
        if (suppressClick && event.detail) event.stopImmediatePropagation();
        suppressClick = false;
      });
      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || this.drag || (handle.id === 'head' && event.target.closest('button'))) return;
        suppressClick = false;
        const { left, top } = this.host.getBoundingClientRect();
        try { handle.setPointerCapture(event.pointerId); } catch { return; }
        this.drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, left, top,
          pill: handle.id === 'pill' };
      });
      handle.addEventListener('pointermove', (event) => {
        const drag = this.drag;
        if (!drag || drag.id !== event.pointerId) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.pos && Math.hypot(dx, dy) < 4) return;
        const { x, y } = this.bounds();
        const left = Math.min(x, Math.max(0, drag.left + dx));
        const top = Math.min(y, Math.max(0, drag.top + dy));
        this.host.style.left = left + 'px';
        this.host.style.top = top + 'px';
        drag.pos = { x: x ? left / x : this.position?.x ?? 1, y: y ? top / y : this.position?.y ?? 1 };
      });
      const finish = (event) => {
        const drag = this.drag;
        if (!drag || drag.id !== event.pointerId) return;
        this.drag = null;
        suppressClick = !!drag.pos;
        if (drag.pos && event.type === 'pointerup') this.commitPosition(drag.pos);
        else this.place();
      };
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
      handle.addEventListener('lostpointercapture', finish);
    }

    dismissUndo() {
      const undo = this.el('undo');
      if (undo.hidden) return;
      clearTimeout(this.timer);
      undo.disabled = undo.hidden = true;
      this.el('toast').classList.remove('show');
    }

    notify(text, undoMs) {
      const toast = this.el('toast'), undo = this.el('undo');
      this.el('notice').textContent = text;
      undo.disabled = undo.hidden = !undoMs;
      toast.classList.add('show');
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (undoMs) this.dismissUndo();
        else toast.classList.remove('show');
      }, undoMs || 2100);
    }

    disarm() {
      if (!this.confirmAction) return;
      clearTimeout(this.confirmTimer);
      this.el('clear').textContent = '清除标记';
      this.el('series').textContent = '套用到' + this.scope;
      this.confirmAction = null;
    }

    destroy() {
      clearTimeout(this.confirmTimer);
      clearTimeout(this.timer);
      clearTimeout(this.exitTimer);
      window.removeEventListener('resize', this.onResize);
      this.layoutObserver.disconnect();
      this.sizeObserver.disconnect();
      this.host.remove();
    }

    render(state, settings, collapsed, pending) {
      const { disabled, seriesKey, hasMark, legacy, media, loading, segments } = state;
      const el = this.el;
      this.settings = settings;
      this.collapsed = collapsed;
      const { panelPos, panelOpacity } = settings;
      const valid = (axis) => Number.isFinite(axis) && axis >= 0 && axis <= 1;
      this.position = valid(panelPos?.x) && valid(panelPos?.y) ? panelPos : null;
      const opacity = Number.isFinite(panelOpacity) ? Math.max(.4, Math.min(1, panelOpacity)) : 1;
      this.host.style.setProperty('--panel-opacity', String(opacity));
      el('card').classList.toggle('off', !settings.enabled || !settings.autoSkip);
      el('toggle').textContent = disabled ? '启用' : '禁用';
      el('toggle').classList.toggle('on', disabled);
      el('toggle').disabled = !media?.key;
      el('toggle').title = disabled ? '恢复本视频的 OP/ED 跳过' : '本视频不跳过 OP/ED';
      const scope = state.seriesLabel || '本季';
      if (this.editScope !== state.editScope) this.disarm();
      this.editScope = state.editScope;
      this.scope = scope;
      this.shared = state.hasSeries;
      const item = seriesKey?.startsWith('ugc:') ? '当前分 P' : '本集';
      for (const type of ['op', 'ed']) {
        const seg = segments.find((s) => s.type === type);
        const range = el('range-' + type);
        range.textContent = seg
          ? [formatTime(seg.from), '–', formatTime(seg.to), '·', sourceLabel(seg, scope)].join(' ')
          : disabled ? '已禁用' : loading ? '识别中…' : '无区间';
        range.classList.toggle('none', !seg);
        el('skip-' + type).disabled = !seg;
        el('del-' + type).style.display = seg?.src === 'manual' ? 'flex' : 'none';
      }
      // 胶囊状态下用快捷键标记时，临时展开到终点，不改用户的收起偏好。
      if (pending && pending !== this.pendingLabel) {
        this.revealMark = true;
        this.setDetails(true);
      }
      if (!pending) this.revealMark = false;
      this.pendingLabel = pending;
      el('mark-label').textContent = pending ? pending + ' · 到终点后点「止」' : '按当前播放位置标记';
      el('mark-actions').hidden = !(pending || hasMark || state.hasSeries);
      el('series').style.display = seriesKey && hasMark ? 'inline' : 'none';
      if (this.confirmAction !== 'series') el('series').textContent = '套用到' + scope;
      el('clear').title = '清除' + item + '手动标记' + (state.hasSeries ? '和已套用的' + scope + '规则' : '');
      el('restore').textContent = '复制到' + item;
      el('legacy').hidden = !legacy;
      this.layout();
      this.live(state, settings, pending);
    }

    live({ disabled, loading, error, segments, time, duration, waiting, fpStatus, seriesLabel = '本季' }, settings, pending) {
      if (this.el('card').style.display === 'none') return;
      const sources = [...new Set(segments.map((s) => sourceLabel(s, seriesLabel)))].join(' + ');
      const suffix = pending || waiting || (!settings.enabled || !settings.autoSkip ? '已暂停' : disabled ? '已禁用' : loading ? '识别中…' :
        sources || (fpStatus ? (fpStatus.includes('停止学习') ? '指纹不可用' : '跨集学习中') :
          error ? '识别失败' : '无分段数据'));
      const label = formatTime(time) + ' / ' + formatTime(duration) + ' · ' + suffix;
      const status = this.el('status');
      if (status.textContent !== label) status.textContent = status.title = label;
      for (const type of ['op', 'ed']) {
        const hit = segments.some((s) => s.type === type && time >= s.from && time < s.to);
        this.el('range-' + type).classList.toggle('hit', hit);
      }
    }
  }

  globalThis.BiliOpedPanel = Panel;
})();

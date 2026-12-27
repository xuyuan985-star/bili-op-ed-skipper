/* 面板仅展示快照并上报用户操作，不持有播放器或识别状态。 */
(() => {
  'use strict';

  const { formatTime, SOURCE_LABEL } = globalThis.BiliOpedParse;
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
.foot[hidden] { display:none; }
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
.toast.show #undo { margin-left: 10px; color: #ffabc3; pointer-events: auto; }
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
      this.host.style.cssText = 'position:fixed;right:16px;bottom:96px;z-index:2147483647;display:block;pointer-events:auto;';
      const root = this.host.attachShadow({ mode: 'open' });
      root.innerHTML = PANEL_HTML;
      this.el = (key) => root.getElementById(key);
      for (const [key, fn] of Object.entries(actions)) {
        if (key !== 'mark') this.el(key).addEventListener('click', fn);
      }
      root.querySelectorAll('[data-mark]').forEach((btn) => {
        btn.addEventListener('click', () => actions.mark(...btn.dataset.mark.split('-')));
      });
      this.relocate();
    }

    relocate() {
      const parent = document.fullscreenElement || document.webkitFullscreenElement || document.body || document.documentElement;
      if (this.host.parentNode !== parent) parent.appendChild(this.host);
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

    destroy() {
      clearTimeout(this.timer);
      this.host.remove();
    }

    render(state, settings, collapsed, pending) {
      const { disabled, seriesKey, hasMark, legacy, media, loading, segments } = state;
      const el = this.el;
      el('card').style.display = settings.showPanel && !collapsed ? 'block' : 'none';
      el('pill').style.display = settings.showPanel && collapsed ? 'flex' : 'none';
      el('card').classList.toggle('off', !settings.enabled || !settings.autoSkip);
      el('toggle').textContent = disabled ? '启用' : '禁用';
      el('toggle').classList.toggle('on', disabled);
      el('toggle').disabled = !media?.key;
      el('toggle').title = disabled ? '恢复本视频的 OP/ED 跳过' : '本视频不跳过 OP/ED';
      for (const type of ['op', 'ed']) {
        const seg = segments.find((s) => s.type === type);
        const range = el('range-' + type);
        range.textContent = seg
          ? [formatTime(seg.from), '–', formatTime(seg.to), '·', SOURCE_LABEL[seg.src]].join(' ')
          : disabled ? '已禁用' : loading ? '识别中…' : '无区间';
        range.classList.toggle('none', !seg);
        el('skip-' + type).disabled = !seg;
        el('del-' + type).style.display = seg?.src === 'manual' ? 'flex' : 'none';
      }
      el('mark-label').textContent = pending ? pending + ' · 到终点后点「止」' : '手动标记（按当前播放位置）';
      el('series').style.display = seriesKey && hasMark ? 'inline' : 'none';
      el('legacy').hidden = !legacy;
      this.live(state, settings, pending);
    }

    live({ disabled, loading, error, segments, time, duration, waiting, fpStatus }, settings, pending) {
      const sources = [...new Set(segments.map((s) => SOURCE_LABEL[s.src]))].join(' + ');
      const suffix = pending || waiting || (!settings.enabled || !settings.autoSkip ? '已暂停' : disabled ? '已禁用' : loading ? '识别中…' :
        sources || (fpStatus ? (fpStatus.includes('停止学习') ? '指纹不可用' : '跨集学习中') :
          error ? '识别失败' : '无分段数据'));
      const label = formatTime(time) + ' / ' + formatTime(duration) + ' · ' + suffix;
      const status = this.el('status');
      if (status.textContent !== label) status.textContent = label;
      for (const type of ['op', 'ed']) {
        const hit = segments.some((s) => s.type === type && time >= s.from && time < s.to);
        this.el('range-' + type).classList.toggle('hit', hit);
      }
    }
  }

  globalThis.BiliOpedPanel = Panel;
})();

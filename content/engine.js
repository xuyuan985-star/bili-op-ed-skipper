/* 所有跳转都由当前播放事件或巡检驱动，没有跨页面存活的延时命令。 */
(() => {
  'use strict';

  const signature = (seg) => [seg.type, seg.from, seg.to, seg.src].join('|');
  const inside = (seg, t) => t >= seg.from && t < seg.to - 0.3;
  const due = (seg, t, settings) => t >= seg.from + Math.max(0, Number(settings?.delaySec) || 0);
  const actionFor = (seg, settings) =>
    seg.type === 'ed' && ['pause', 'next'].includes(settings.edAction) ? settings.edAction : 'seek';

  function automatic(seg, settings) {
    return !['suggestion', 'audioHint', 'visualHint', 'peerEndingHint'].includes(seg.src) && settings.enabled && settings.autoSkip &&
      (seg.type === 'op' ? settings.autoSkipOp : settings.autoSkipEd);
  }

  class PlaybackEngine {
    constructor({ send, current, notify, dismissUndo = () => {}, now = () => performance.now() }) {
      this.send = send;
      this.current = current;
      this.notify = notify;
      this.dismissUndo = dismissUndo;
      this.now = now;
      this.reset();
    }

    clearUndo() {
      if (!this.lastSkip) return;
      this.lastSkip = null;
      this.dismissUndo();
    }

    canUndo(video) {
      const skip = this.lastSkip;
      return !!skip && this.now() < skip.until && video === skip.video &&
        this.current(video) && video.currentSrc === skip.src && !video.seeking && video.readyState >= 1;
    }

    undo(video) {
      const skip = this.lastSkip;
      const valid = this.canUndo(video);
      this.clearUndo();
      // 沿用同一片段的已完成状态，撤销后不会被自动跳回终点。
      return valid && this.start(video, skip.seg, 'seek', false, skip.origin);
    }

    reset() {
      this.clearUndo();
      this.active = null;
      this.done = new Set();
      this.blocked = new Set();
    }

    // 失败或用户取消时只压制当前这一次进入，手动操作仍可重试。
    cancel(message) {
      this.clearUndo();
      if (!this.active) return;
      this.blocked.add(this.active.key);
      this.active = null;
      if (message) this.notify(message);
    }

    onSeeking(video) {
      if (this.lastSkip?.video === video) this.clearUndo();
      const op = this.active;
      if (!op || op.video !== video) return;
      if (op.action !== 'seek' || Math.abs(video.currentTime - op.target) > 1) this.cancel();
    }

    valid(op) {
      return this.active === op && this.current(op.video) && op.src === op.video.currentSrc;
    }

    step(video, segments, settings, suspended) {
      if (this.lastSkip && (suspended || !settings.showToast || !this.canUndo(video))) this.clearUndo();
      const op = this.active;
      if (op) {
        const relevant = !suspended && op.video === video && this.valid(op) &&
          segments.some((seg) => signature(seg) === op.key) &&
          (!op.auto || (automatic(op.seg, settings) && actionFor(op.seg, settings) === op.action));
        if (!relevant) this.cancel();
        else this.verify(op, settings);
        return;
      }
      if (!video || suspended || video.ended || video.seeking || video.paused || video.readyState < 1 ||
          !Number.isFinite(video.duration) || video.duration <= 0 || !Number.isFinite(video.currentTime)) return;

      for (const seg of segments) {
        const key = signature(seg);
        if (!inside(seg, video.currentTime)) {
          this.blocked.delete(key);
          continue;
        }
        if (this.done.has(seg.type) || this.blocked.has(key) || !automatic(seg, settings)) continue;
        if (!due(seg, video.currentTime, settings)) continue;
        this.start(video, seg, actionFor(seg, settings), true);
        return;
      }
    }

    start(video, seg, action = 'seek', auto = false, target = seg.to) {
      if (!video || !this.current(video) || !Number.isFinite(video.duration) || video.duration <= 0 ||
          seg.to > video.duration + 1 || !Number.isFinite(seg.to)) return false;
      this.cancel();
      const op = {
        video, seg, auto, action, key: signature(seg), src: video.currentSrc,
        start: this.now(), origin: video.currentTime,
        target: Math.min(target, Math.max(0, video.duration - 0.15)),
      };
      this.active = op;
      op.via = this.send(action, op.target);
      if (!this.valid(op)) return true; // 同步切集，交给导航处理
      if (op.via === 'none') {
        if (action === 'next') {
          this.cancel('无法切换下一集，请手动切换');
          return false;
        }
        this.native(op);
      }
      if (this.valid(op)) this.verify(op);
      return true;
    }

    native(op) {
      if (!this.valid(op)) return;
      op.via = 'video';
      try {
        if (op.action === 'pause') op.video.pause();
        else op.video.currentTime = op.target;
      } catch {
        this.cancel('播放器未执行操作，请手动重试');
      }
    }

    verify(op, settings) {
      const { action, video, seg } = op;
      const elapsed = this.now() - op.start;
      if (action === 'next') {
        // 只由控制器确认媒体已切换，绝不连点下一集。
        if (elapsed >= 4000) this.cancel('未确认切集，请手动切换');
        return;
      }
      const reached = action === 'pause' ? video.paused :
        !video.seeking && video.currentTime >= op.target - 0.15 && video.currentTime <= op.target + 1.5;
      if (reached) {
        this.done.add(seg.type);
        this.active = null;
        if (op.auto && action === 'seek') {
          const undoMs = 8000;
          this.lastSkip = { video, seg, src: op.src, origin: op.origin, until: this.now() + undoMs };
          this.notify('已跳过' + globalThis.BiliOpedParse.TYPE_LABEL[seg.type], undoMs);
        } else if (op.auto) this.notify('已停在片尾');
        return;
      }
      if (video.ended || (op.auto && video.paused)) return this.cancel();
      if (elapsed >= 2500) return this.cancel('播放器未确认操作，请手动重试');
      if (video.seeking || op.via !== 'player' || elapsed < 650) return;

      // 等待播放器期间延迟可能被调高。放弃本次补跳，达到新起点后仍可正常触发。
      if (op.auto && !due(seg, video.currentTime, settings)) {
        this.active = null;
        return;
      }

      // 只有原进度仍在自然播放、播放器吞掉命令时才允许一次原生补跳。
      const delta = video.currentTime - op.origin;
      const expected = elapsed / 1000 * Math.abs(video.playbackRate || 1);
      if (delta < -0.1 || delta > expected + 0.75 || (op.auto && !inside(seg, video.currentTime))) {
        return this.cancel();
      }
      this.native(op);
      if (this.valid(op)) this.verify(op);
    }
  }

  globalThis.BiliOpedEngine = PlaybackEngine;
})();

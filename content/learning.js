/* 每个实例只服务一个播放节点和分 P。只向本地存储发送半秒时间格和两个粗粒度指纹。 */
(() => {
  'use strict';
  const { Matcher, side } = globalThis.BiliOpedFingerprint;

  class Learning {
    constructor({ video, media, info, alias, marks, cautious, preview = false, lookup, current, update }) {
      this.video = video;
      this.duration = video.duration;
      this.src = video.currentSrc;
      this.cautious = cautious;
      this.preview = preview;
      this.media = media;
      this.cid = String(info.cid);
      this.lookup = lookup;
      this.current = current;
      this.update = update;
      this.ranges = [];
      this.rows = [];
      this.learned = [];
      this.replayStart = 0;
      this.last = -1;
      this.status = '正在确认所属合集';
      this.signal = '';
      this.empty = 0;
      this.frameAt = -Infinity;
      this.frameId = null;
      this.onFrame = (now, metadata) => {
        this.frameId = null;
        if (this.closed || !side(Math.floor(video.currentTime * 2), this.duration)) return;
        const t = metadata.mediaTime;
        // 低帧率时 currentTime 可能已经落在下一帧。优先用解码帧自己的展示时间。
        if (Number.isFinite(t) && Math.abs(t - video.currentTime) < 0.32) {
          if (this.last !== Math.floor(t * 2) && t * 2 % 1 >= 0.32) {
            this.frameAt = now;
            try { this.poll(t); } catch { this.fail(); }
          }
        }
        this.requestFrame();
      };
      this.open(alias, marks).catch(() => this.fail());
    }

    async open(alias, marks) {
      const { id, page } = this.media;
      const groupInfo = alias ? null : await this.lookup({
        cmd: 'getVideoGroup', media: { kind: 'video', id, page }, cid: this.cid,
      });
      if (this.closed || !this.current()) return;
      this.group = alias ? 'custom:' + alias : groupInfo?.ok ? groupInfo.group : 'post:' + id;
      const data = await this.lookup({
        cmd: 'fp', action: 'load', group: this.group, cid: this.cid, duration: this.duration,
      });
      if (this.closed || !this.current()) return;
      if (!data?.ok) return this.fail();
      this.epoch = data.epoch;
      this.historyKeys = data.history.map(clip => clip.key);
      this.matcher = new Matcher({ ...data, cautious: this.cautious, group: this.group, cid: this.cid, duration: this.duration, marks });
      if (this.preview && this.matcher.needsPreview() && side(Math.floor(this.video.currentTime * 2), this.duration) === 'op') {
        // 不阻塞当前播放和实时判定，异步结果只供本次会话的片头交叉验证。
        this.lookup({ cmd: 'getPreview', media: { id, cid: this.cid, duration: this.duration } }).then(data => {
          if (!this.closed && this.current() && data?.ok) this.matcher.setPreview(data.frames);
        }).catch(() => {});
      }
      const label = alias || (this.group.startsWith('collection:') ? '同一合集' : '同一投稿');
      this.status = label + ' · ' + (data.history.length ? '已载入 ' + data.history.length + ' 集' : '正在学习第一集');
      // 元数据较慢时也保留这次播放已经观察到的开头。
      for (const row of this.rows.slice(this.replayStart)) this.accept(this.matcher.push(row));
      this.flush();
    }

    fail() {
      this.status = '本地指纹不可用，已停止学习';
      this.close(false);
    }

    accept(result) {
      if (!result || !this.current() || this.closed) return;
      const { predicted, ...range } = result;
      this.ranges.push(result);
      // 只让完整观察到边界的第二集成为模板。预测并跳过的部分不参与模板传播。
      if (!predicted) this.learned.push(range);
      this.flush();
      this.update(result);
    }

    flush() {
      if (!this.matcher || this.closed || (!this.rows.length && !this.learned.length)) return;
      this.lookup({
        cmd: 'fp', action: 'save', group: this.group, cid: this.cid, key: this.media.key,
        duration: this.duration, epoch: this.epoch, rows: this.rows.splice(0), learned: this.learned.splice(0),
      }).then((result) => {
        if (!result?.ok && !this.closed) this.fail();
      });
    }

    requestFrame() {
      if (this.frameId != null || this.closed || !this.video.requestVideoFrameCallback) return;
      this.frameId = this.video.requestVideoFrameCallback(this.onFrame);
    }

    cancelFrame() {
      if (this.frameId != null) this.video.cancelVideoFrameCallback?.(this.frameId);
      this.frameId = null;
      this.frameAt = -Infinity;
    }

    interrupt() {
      this.cancelFrame();
      // 历史还没载入时也要切断识别序列。已看过的格子仍可保存。
      if (!this.matcher) this.replayStart = this.rows.length;
      this.matcher?.interrupt();
      this.flush();
      this.last = -1;
    }

    close(save = true) {
      if (this.closed) return;
      if (save) this.flush();
      this.closed = true;
      this.cancelFrame();
      this.sampler?.close();
      this.sampler = null;
      this.rows.length = 0;
    }

    poll(frameTime) {
      if (this.closed) return;
      const v = this.video;
      if (!this.current()) return;
      if (v.ended) {
        this.accept(this.matcher?.ended());
        this.flush();
        return;
      }
      if (v.paused || v.seeking || v.readyState < 2) return;
      const t = (frameTime ?? v.currentTime) * 2;
      const bin = Math.floor(t);
      if (this.last === bin) return;
      if (!side(bin, this.duration)) {
        if (this.sampler) {
          this.sampler.close();
          this.sampler = null;
          this.interrupt();
        }
        return;
      }
      if (frameTime == null && v.videoWidth && v.requestVideoFrameCallback) {
        this.requestFrame();
        // 音频稿、后台标签页或解码器没有持续提供画面回调时，轮询接管。
        if (performance.now() - this.frameAt < 650) return;
      }
      // 尽量靠近每个时间格的中心，倍速播放也按媒体时间采样。
      if (t - bin < 0.32) return;
      this.last = bin;
      this.sampler ||= new globalThis.BiliOpedSampler(v);
      const { a, v: frame } = this.sampler.sample();
      if (a == null && frame == null) {
        if (++this.empty >= 8) this.signal = '暂时读不到音频或画面';
        return;
      }
      this.empty = 0;
      this.signal = a == null ? '画面' : frame == null ? '音频' : '音频和画面';
      const row = [bin, a, frame];
      this.rows.push(row);
      this.accept(this.matcher?.push(row));
      if (this.rows.length >= 8) this.flush();
    }
  }

  globalThis.BiliOpedLearning = Learning;
})();

/* 指纹时间轴。一个 bin 对应半秒媒体时间，拖动、停顿与倍速不能生成额外证据。 */
(() => {
  'use strict';

  const windowSec = (duration) => Math.min(300, duration * 0.35);
  function side(bin, duration) {
    const sec = bin / 2;
    if (!Number.isInteger(bin) || sec < 0 || sec >= duration || !Number.isFinite(duration) || duration < 60) return '';
    if (sec < windowSec(duration)) return 'op';
    if (sec >= duration - windowSec(duration)) return 'ed';
    return '';
  }

  function plausible(seg, duration) {
    if (!seg || !['op', 'ed'].includes(seg.type) || !Number.isFinite(seg.from) || !Number.isFinite(seg.to)) return false;
    const length = seg.to - seg.from;
    const edge = seg.type === 'op' ? seg.from : duration - seg.to;
    return seg.from >= 0 && seg.to <= duration && length >= 8.5 && length <= Math.min(180, duration / 4)
      && edge <= Math.min(120, duration / 6) && side(Math.floor(seg.from * 2), duration) === seg.type
      && side(Math.ceil(seg.to * 2) - 1, duration) === seg.type;
  }

  function distance(a, b) {
    let n = a ^ b;
    n -= (n >>> 1) & 0x55555555;
    n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
    return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }

  const channels = [
    { index: 1, signal: 'audio', threshold: 7 },
    { index: 2, signal: 'visual', threshold: 5 },
  ];

  // 每个时间偏移是一条独立的匹配序列。只保存连续命中、变化量与相邻错误对齐的代价。
  class Alignment {
    constructor(clip, type, channel, anchor, cautious) {
      this.cautious = cautious;
      this.type = type;
      this.channel = channel;
      this.peer = String(clip.cid);
      this.duration = clip.duration;
      this.samples = new Map();
      this.runs = new Map();
      for (const row of clip.rows) {
        if (row[channel.index] != null && side(row[0], clip.duration) === type) {
          this.samples.set(row[0], row[channel.index]);
        }
      }
      this.anchor = plausible(anchor, clip.duration) ? anchor : null;
      this.repetitive = !!this.anchor && this.loops(this.anchor.from, this.anchor.to);
    }

    reset() {
      this.runs.clear();
      this.earlier = null;
    }

    // 同一片段要有多种可区分的特征。只来回切换几个画面的循环不能算片头。
    strong(run, minBins) {
      const span = run.last - run.first + 1;
      return span >= minBins && run.hits >= span * 0.72 && run.changes >= 4 &&
        run.distinct.length >= 5 && run.controls >= 7 && run.contrast >= run.controls * 3;
    }

    // 已知区间内反复播放相同的短循环，单看开头很难确定正文从哪里开始。
    loops(from, to, minLag = 2) {
      const start = Math.ceil(from * 2), end = Math.floor(to * 2);
      for (let lag = minLag; lag <= Math.min(24, (end - start) / 2); lag++) {
        let n = 0, repeated = 0;
        for (let i = start + lag; i < end; i++) {
          const a = this.samples.get(i), b = this.samples.get(i - lag);
          if (a == null || b == null) continue;
          n++;
          if (distance(a, b) <= 3) repeated++;
        }
        // 短模板丢帧后可比样本不足八对时，至少五对全中才拒绝。
        if ((n >= 8 && repeated >= n * 0.85) || (n >= 5 && repeated === n)) return true;
      }
      // 不同相位可能只对齐到循环的最后一轮。检查参考集相邻的整轮，
      // 防止把单轮当作新边界存进指纹库。
      const width = end - start;
      if (width <= 48) {
        for (let lag = Math.floor(width / 2) + 1; lag <= Math.min(width, 24); lag++) {
          for (const shift of [-lag, lag]) {
            let repeats = 0;
            for (let i = start; i < end; i++) {
              const a = this.samples.get(i), b = this.samples.get(i + shift);
              if (a != null && b != null && distance(a, b) <= 3) repeats++;
            }
            if (repeats >= width * 0.85) return true;
          }
        }
      }
      return false;
    }

    // 片尾字幕画面变化慢。仅当学到的片尾和当前对齐都紧贴自然结尾，
    // 才能用更严格的逐帧一致性与明确的换页信号代替频繁的镜头切换。
    endAligned(run, offset, duration) {
      const span = run.last - run.first + 1;
      return this.type === 'ed' && this.channel.signal === 'visual' && this.anchor.signal === 'visual' &&
        Math.abs(this.anchor.to - this.duration) <= 0.75 &&
        Math.abs(this.anchor.to - offset / 2 - duration) <= 0.75 &&
        run.hits >= Math.max(13, span * 0.9) && run.errors <= run.hits * 1.25 &&
        run.distinct.length >= 4 && run.changes >= 1 && run.controls >= 10 && run.contrast >= run.controls * 5;
    }

    // 少一两帧的另一份模板也有否决权，否则较长的版本可能抢先截掉正文。
    supported(run) {
      return run.hits >= Math.max(7, (run.last - run.first + 1) * 0.72) && run.distinct.length >= 4 &&
        run.changes >= 3 && run.controls >= 4 && run.contrast >= run.controls * 3;
    }

    earlierEnd(seg) {
      return this.earlier && Math.abs(seg.from - this.earlier.from) <= 3 && seg.to > this.earlier.to + 2;
    }

    conflicts(bin, to, duration) {
      if (!this.anchor || this.repetitive) return false;
      for (const [offset, r] of this.runs) {
        const target = Math.min(duration, this.anchor.to - offset / 2);
        if (Math.abs(target - to) <= 2 || bin - r.last > 2 ||
            r.first + offset > this.anchor.from * 2 + 12) continue;
        if (this.supported(r)) return true;
      }
      return false;
    }

    // 快切镜头的取样相位不同会使个别画面完全错开。仍需同一个偏移上的 9 次
    // 清晰命中，且与错位样本的差异至少是通常快速匹配要求的两倍。
    highMotion(run) {
      const span = run.last - run.first + 1;
      return this.channel.signal === 'visual' && run.hits >= Math.max(9, span * 0.55) &&
        run.changes >= 4 && run.distinct.length >= 5 && run.controls >= 8 &&
        run.contrast >= run.controls * 10 && run.errors <= run.hits * 2 &&
        run.last - run.previous <= 3;
    }

    // 强特征可走短窗口。弱信号仍用原来的长窗口，不能只缩短计时器。
    quick(run) {
      const span = run.last - run.first + 1;
      return span >= 9 && run.hits >= Math.max(9, Math.ceil(span * 0.8)) && run.changes >= 4 &&
        run.distinct.length >= 5 && run.controls >= 6 && run.contrast >= run.controls * 5 &&
        run.errors <= run.hits * (this.channel.index === 1 ? 4 : 3);
    }

    // 两份历史画面都在本集同一起点附近出现，允许快速剪辑导致的局部错帧。
    // 只有原模板负责给出终点。第二份历史必须独立匹配，不能借同集的音轨重复计票。
    supports(bin, from, minHits) {
      if (this.channel.signal !== 'visual' || this.repetitive) return false;
      for (const r of this.runs.values()) {
        const span = bin - r.first + 1;
        if (r.last !== bin || span < 9 || Math.abs(r.first - from * 2) > 3) continue;
        if (r.hits >= Math.max(minHits, span * 0.7) && r.changes >= 3 && r.distinct.length >= 4 &&
            r.controls >= 5 && r.contrast >= r.controls * 7 && r.errors <= r.hits * 3) return true;
      }
      return false;
    }

    push(bin, value, duration, candidates) {
      const { samples, runs, anchor, channel, type, peer } = this;
      if (value == null || this.repetitive) return;
      for (const [old, hash] of samples) {
        // 锚点之前的片名卡、预告或静止布景都不能计入识别前缀。
        if (anchor && (old < anchor.from * 2 || old >= anchor.to * 2 - 4)) continue;
        const d = distance(hash, value);
        if (d > channel.threshold) continue;
        const offset = old - bin;
        let run = runs.get(offset);
        if (!run || bin - run.last > 6) {
          run = { first: bin, hits: 0, changes: 0, controls: 0, contrast: 0, errors: 0,
            prior: value, priorRef: hash, distinct: [], previous: bin };
          runs.set(offset, run);
        }
        if (distance(run.prior, value) >= 8 && distance(run.priorRef, hash) >= 8) {
          run.firstChange ??= bin;
          run.changes++;
          run.prior = value;
          run.priorRef = hash;
        }
        const control = samples.get(old - 3);
        if (control != null) {
          run.controls++;
          run.contrast += distance(control, value) - d;
        }
        if (run.distinct.length < 5 && run.distinct.every((code) => distance(code, hash) >= 6)) {
          run.distinct.push(hash);
        }
        run.errors += d;
        run.hits++;
        run.previous = run.last ?? bin;
        run.last = bin;
        // 有已知边界的模板，允许只听/看前缀。决不从未知尾界猜一个跳转长度。
        if (!anchor || old < anchor.from * 2 + 8 || old >= anchor.to * 2 - 4 ||
            run.first + offset > anchor.from * 2 + 12) continue;
        // 延长确认时短片头已放完，不能让其反对证据随 run 过期而消失。
        // 否则两集动画后的同款演播室会被长模板误当成片头的一部分。
        if (type === 'op' && old >= anchor.to * 2 - 9 && this.supported(run)) {
          this.earlier = { from: anchor.from - offset / 2, to: anchor.to - offset / 2 };
        }
        const motion = !this.cautious && this.highMotion(run);
        const quick = !this.cautious && (this.quick(run) || this.endAligned(run, offset, duration));
        const minBins = this.cautious ? 18 : 16;
        const confirmed = motion || (bin - run.previous <= 1 && (quick ||
          (old >= anchor.from * 2 + minBins - 2 && this.strong(run, minBins))));
        let support = 0;
        if (!confirmed) {
          if (this.cautious || type !== 'op' || channel.signal !== 'visual' ||
              run.changes < 3 || run.distinct.length < 4 || run.controls < 5 ||
              run.contrast < run.controls * 7 || run.errors > run.hits * 3 || run.hits < 6) continue;
          const ratio = run.hits / (bin - run.first + 1);
          if (ratio < 0.4) continue;
          support = ratio >= 0.7 && run.hits >= 7 ? 7 : 12;
        }
        const from = Math.max(0, anchor.from - offset / 2);
        const to = Math.min(duration, anchor.to - offset / 2);
        const seg = { type, from, to, peer, signal: channel.signal };
        if (!plausible(seg, duration)) continue;
        // 频谱窗包含刚刚播放的声音。纯音频推断的终点留半秒余量，人工边界不修改。
        if (anchor.signal === 'audio' && to < duration) seg.to -= 0.5;
        candidates.push({ seg, hits: run.hits, predicted: true, offset, first: run.first, support });
      }

      for (const [offset, run] of runs) {
        if (bin - run.last < 4) continue;
        // 转黑和淡入期间可能连续缺帧。只在参考集确有足够后续画面时判定分岔。
        let after = 0;
        for (let t = run.last + 1; t <= bin && t <= run.last + 6; t++) {
          if (samples.has(t + offset)) after++;
        }
        if (after < 4 && bin - run.last < 6) continue;
        runs.delete(offset);
        if (anchor || bin - run.last > 6 || after < 4 || !this.discovered(run)) continue;
        // 滚动字幕可能同时命中相邻的几个偏移。较弱对齐先断开时，
        // 仍有更完整的连续匹配就不能把此处认作片尾终点。
        const better = [...runs.values()].some((r) =>
          r.last > run.last && Math.abs(r.first - run.first) < 12 && r.hits >= run.hits &&
          r.errors / r.hits <= run.errors / run.hits + 0.5);
        if (!better) this.finish(offset, run, duration, candidates);
      }
    }

    discovered(run) {
      // 短片头必须有足够清晰的时序差异，防止把固定布景或重复讲课画面当片头。
      return this.strong(run, 24) || (this.strong(run, 17) &&
        run.contrast >= run.controls * 6 && run.errors <= run.hits * 3);
    }

    finish(offset, run, duration, candidates) {
      // 演播室固定机位常紧挨片头或字幕。先剔除开头连续不变的背景。
      const first = this.channel.index === 2 && run.firstChange - run.first >= 6 ? run.firstChange : run.first;
      const from = first / 2;
      // 正片内偶然的单帧碰撞不能把跳转位置拖到正片中。
      const last = run.last - run.previous > 2 ? run.previous : run.last;
      const to = Math.min(duration, (last + 1) / 2);
      const seg = { type: this.type, from, to, signal: this.channel.signal, peer: this.peer };
      const old = { ...seg, from: from + offset / 2, to: Math.min(this.duration, to + offset / 2) };
      if (plausible(seg, duration) && plausible(old, this.duration) && !this.loops(old.from, old.to)) {
        candidates.push({ seg, hits: run.hits, predicted: false });
      }
    }

    ended(duration, candidates) {
      if (this.type !== 'ed' || this.anchor) return;
      for (const [offset, run] of this.runs) {
        // 片尾完全相同且两集均自然结束，无需再等两秒差异样本。
        if (this.discovered(run) && Math.abs(run.last + 1 - duration * 2) <= 2 &&
            Math.abs(run.last + offset + 1 - this.duration * 2) <= 2) {
          this.finish(offset, run, duration, candidates);
        }
      }
    }
  }

  // 低动态字幕没有足够多的切镜。先在两集完整的尾部找共同后缀，
  // 再要求本集在同一倒计时位置也出现相同的两页。仅有静态背景不算证据。
  function sharedTail(a, b, limit) {
    let longest = 0;
    for (let shift = -3; shift <= 3; shift++) {
      let count = 0, hits = 0, nearEnd = 0, changes = 0, last = 0;
      let priorA, priorB;
      const scenes = [];
      const start = Math.max(1, 1 - shift);
      for (let t = start; t <= limit; t++) {
        const x = a.get(t), y = b.get(t + shift);
        if (x == null || y == null) continue;
        count++;
        if (distance(x, y) > 4) continue;
        if (t - last > 8) break;
        last = t;
        hits++;
        if (t <= 12) nearEnd++;
        if (priorA == null || (distance(x, priorA) >= 6 && distance(y, priorB) >= 6)) {
          if (priorA != null) changes++;
          priorA = x;
          priorB = y;
          if (scenes.length < 3 && scenes.every((v) => distance(v, x) >= 6)) scenes.push(x);
        }
        const length = t - start + 1;
        if (length >= 40 && nearEnd >= 6 && count >= length * 0.94 && hits >= length * 0.78 &&
            changes >= 2 && scenes.length >= 3) longest = Math.max(longest, Math.min(t, t + shift));
      }
    }
    return longest;
  }

  class EndingConsensus {
    constructor(alignments, duration) {
      this.end = Math.round(duration * 2);
      this.duration = duration;
      this.recent = [];
      this.pairs = [];
      const limit = Math.floor(Math.min(180, duration / 2));
      const refs = [];
      for (const a of alignments) {
        if (a.channel.signal !== 'visual' || a.repetitive) continue;
        // 已有人工标记、或已经知道片尾后还有内容时，不将其外推到全片结尾。
        if (a.anchor && (!a.anchor.signal || a.duration - a.anchor.to > 1)) continue;
        const end = Math.round(a.duration * 2);
        const values = new Map();
        for (let i = 1; i <= Math.min(limit, a.duration / 2); i++) {
          const value = a.samples.get(end - i);
          if (value != null) values.set(i, value);
        }
        if (values.size < 38 || !(values.has(1) || values.has(2))) continue;
        const ref = { values, peer: a.peer, alignment: a };
        for (const other of refs) {
          const span = sharedTail(values, other.values, limit);
          // 静态字幕的相邻几帧高度相似。检查至少两秒的周期，也覆盖更短周期的倍数。
          const loops = (x) => x.loops(x.duration - span / 2, x.duration, 4);
          if (span && !loops(a) && !loops(other.alignment)) {
            this.pairs.push({ ref, other, span });
          }
        }
        refs.push(ref);
      }
    }

    // 每一集在相同的倒计时位置从各自的正文切入同一张字幕页。
    // 转场前后的内容、转场时刻、字幕细节的变化都要吻合，纯静帧不能触发。
    titleCut(values) {
      const plate = this.recent.slice(-10);
      const { left, hash } = plate[0];
      const last = plate.at(-1);
      if (left - last.left !== 9 || new Set(plate.map((p) => p.hash)).size < 3) return false;
      const prior = this.recent.slice(-13, -10);
      if (prior[0].left - left > 4 || !prior.every((p) => distance(last.hash, p.hash) >= 8)) return false;
      for (let shift = -3; shift <= 3; shift++) {
        const start = left + shift;
        const target = values.get(start - 9);
        if (target == null || distance(target, last.hash) > 3) continue;
        const opening = values.get(start);
        if (opening == null || distance(opening, hash) > 8) continue;
        if (![1, 2, 3].every((i) => values.has(start + i) && distance(values.get(start + i), target) >= 8)) continue;
        let errors = 0, hits = 0;
        for (const p of plate) {
          const x = values.get(p.left + shift);
          if (x == null) continue;
          const err = distance(x, p.hash);
          errors += err;
          if (err <= 3) hits++;
        }
        if (hits >= 9 && errors <= 13) return true;
      }
      return false;
    }

    matches(values) {
      // 两边要同步换页，前后各至少两帧，容许半秒格边缘处少量错位。
      const first = this.recent[0];
      for (let shift = -2; shift <= 2; shift++) {
        const ref = values.get(first.left + shift);
        if (ref == null || distance(ref, first.hash) > 3) continue;
        let hits = 0, before = 0, after = 0, errors = 0;
        for (const { left, hash } of this.recent) {
          const x = values.get(left + shift);
          if (x == null) continue;
          const error = distance(x, hash);
          if (error > 4) continue;
          hits++;
          errors += error;
          if (distance(first.hash, hash) >= 6 && distance(ref, x) >= 6) after++;
          else if (!after) before++;
        }
        if (before >= 2 && after >= 2 && hits >= 12 && errors <= hits * 1.6) return true;
      }
      return false;
    }

    push(bin, hash) {
      const left = this.end - bin;
      if (!this.pairs.length || left > 180 || left < 5 || hash == null) return null;
      this.recent.push({ left, hash });
      if (this.recent.length > 14) this.recent.shift();
      if (this.recent.length < 14 || this.recent[0].left - left > 15) return null;
      // 同一参考可能参与多对，单次采样只需做一次交叉验证。
      const cutChecks = new Map(), pageChecks = new Map();
      const passes = (memo, ref, check) => {
        if (!memo.has(ref)) memo.set(ref, check.call(this, ref.values));
        return memo.get(ref);
      };
      for (const { ref, other, span } of this.pairs) {
        if (this.recent[4].left > span + 3) continue;
        const cut = passes(cutChecks, ref, this.titleCut) && passes(cutChecks, other, this.titleCut);
        if (!cut && (this.recent[0].left > span + 2 ||
            !passes(pageChecks, ref, this.matches) || !passes(pageChecks, other, this.matches))) continue;
        const seg = { type: 'ed', signal: 'visual', peer: ref.peer,
          from: this.duration - Math.min(span, this.recent[cut ? 4 : 0].left) / 2, to: this.duration };
        if (plausible(seg, this.duration)) return { seg, hits: 12, predicted: true };
      }
      return null;
    }
  }

  class Matcher {
    constructor({ group, cid, duration, history, marks = {}, cautious = false }) {
      this.duration = duration;
      this.alignments = { op: [], ed: [] };
      this.results = {};
      this.frames = new Map();
      this.audioVeto = new Set();
      this.cautious = cautious;
      this.conflicts = new Set();
      this.last = null;
      const seen = new Set([String(cid)]);
      for (const clip of history) {
        if (clip.group !== group || seen.has(String(clip.cid)) || !Array.isArray(clip.rows)) continue;
        seen.add(String(clip.cid));
        for (const type of ['op', 'ed']) {
          const manual = marks[clip.key]?.[type];
          const anchor = manual ? { type, from: manual.from, to: manual.to }
            : clip.learned?.find((s) => s.type === type && s.peer !== String(clip.cid));
          for (const channel of channels) {
            const alignment = new Alignment(clip, type, channel, anchor, cautious);
            if (alignment.samples.size >= 14) this.alignments[type].push(alignment);
          }
        }
      }
    }

    // 同一背景音乐可能铺在完全不同的口播上。画面不可用时仍允许纯音频匹配。
    contradictsVideo({ seg, first, offset }) {
      if (seg.signal !== 'audio' || first == null) return false;
      if (this.audioVeto.has(seg.type)) return true;
      const ref = this.alignments[seg.type].find((a) => a.peer === seg.peer && a.channel.signal === 'visual');
      if (!ref) return false;
      let compared = 0, different = 0;
      for (const [bin, hash] of this.frames) {
        if (bin < first) continue;
        let best = Infinity;
        for (let i = -1; i <= 1; i++) {
          const code = ref.samples.get(bin + offset + i);
          if (code != null) best = Math.min(best, distance(hash, code));
        }
        if (best === Infinity) continue;
        compared++;
        if (best >= 9) different++;
      }
      if (compared < 7 || different < compared * 0.8) return false;
      this.audioVeto.add(seg.type);
      return true;
    }

    choose(candidates) {
      if (candidates.length) candidates = candidates.filter((c) =>
        (!c.support || this.alignments.op.some((a) => a.peer !== c.seg.peer &&
          a.supports(this.last, c.seg.from, c.support))) && !this.contradictsVideo(c));
      if (!candidates.length) return null;
      candidates.sort((a, b) => Number(b.predicted) - Number(a.predicted) || b.hits - a.hits);
      const { seg, predicted } = candidates[0];
      // 同时阻止错误的长边界再次写入学习库。
      if (this.alignments[seg.type].some((a) => a.earlierEnd(seg))) return null;
      if (candidates.some((c) => c.predicted === predicted && Math.abs(c.seg.to - seg.to) > 2) ||
          (predicted && this.alignments[seg.type].some((a) => a.conflicts(this.last, seg.to, this.duration)))) {
        this.conflicts.add(seg.type);
      }
      if (this.conflicts.has(seg.type)) return null;
      return this.results[seg.type] = { ...seg, predicted };
    }

    interrupt() {
      this.frames.clear();
      if (this.ending) this.ending.recent.length = 0;
      for (const list of Object.values(this.alignments)) for (const a of list) a.reset();
      this.last = null;
    }

    push([bin, audio, visual]) {
      const type = side(bin, this.duration);
      if (!type || this.results[type] || this.last === bin) return null;
      if (this.last != null && (bin < this.last || bin - this.last > 6)) this.interrupt();
      this.last = bin;
      if (visual != null) {
        this.frames.set(bin, visual);
        if (this.frames.size > 18) this.frames.delete(this.frames.keys().next().value);
      }
      const candidates = [];
      for (const a of this.alignments[type]) {
        a.push(bin, a.channel.index === 1 ? audio : visual, this.duration, candidates);
      }
      if (type === 'ed' && !this.cautious && visual != null && this.duration - bin / 2 <= 90) {
        this.ending ??= new EndingConsensus(this.alignments.ed, this.duration);
        const consensus = this.ending.push(bin, visual);
        if (consensus) candidates.push(consensus);
      }
      return this.choose(candidates);
    }

    ended() {
      if (this.results.ed) return null;
      const candidates = [];
      for (const a of this.alignments.ed) a.ended(this.duration, candidates);
      return this.choose(candidates);
    }
  }

  globalThis.BiliOpedFingerprint = { Matcher, side, plausible, distance };
})();

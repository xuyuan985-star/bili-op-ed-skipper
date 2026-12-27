/* 仅处理当前播放位置。只把两个 32 位指纹交给匹配器，不保存或传递原始音视频。 */
(() => {
  'use strict';

  // 用同一组正交方向比较 32 个特征，整体增益和亮度偏移不改变符号。
  function fingerprint(values, minDeviation, removeSlope = false) {
    let sum = 0, moment = 0;
    for (let i = 0; i < 32; i++) {
      sum += values[i];
      moment += values[i] * (i - 15.5);
    }
    // 2728 = sum((i - 15.5)^2)。去除频谱的整体倾斜，降低均衡器的干扰。
    const slope = removeSlope ? moment / 2728 : 0;
    let energy = 0;
    for (let i = 0; i < 32; i++) {
      const delta = values[i] - sum / 32 - slope * (i - 15.5);
      energy += delta * delta;
      values[i] = (0xa93c76b1 >>> i) & 1 ? delta : -delta;
    }
    if (energy < 32 * minDeviation * minDeviation) return null;
    // 快速 Walsh-Hadamard 变换，固定符号掩码打散相邻特征。
    for (let width = 1; width < 32; width *= 2) {
      for (let base = 0; base < 32; base += 2 * width) {
        for (let j = base; j < base + width; j++) {
          const a = values[j], b = values[j + width];
          values[j] = a + b;
          values[j + width] = a - b;
        }
      }
    }
    let bits = 0;
    for (let i = 0; i < 32; i++) if (values[i] > 0) bits |= 1 << i;
    return bits >>> 0;
  }

  // 48 kHz 时约 340 ms 的 FFT 窗。按实际采样率划分频带，兼容 44.1/48 kHz。
  function audioFingerprint(analyser, bins, edges, features) {
    analyser.getFloatFrequencyData(bins);
    let peak = -Infinity;
    for (let i = 0; i < 32; i++) {
      const left = edges[i], center = edges[i + 1], right = edges[i + 2];
      let total = 0, weights = 0;
      for (let k = left; k < right; k++) {
        const w = k < center ? (k - left) / (center - left) : (right - k) / (right - center);
        if (Number.isFinite(bins[k])) total += w * 10 ** (bins[k] / 10);
        weights += w;
      }
      const db = 10 * Math.log10(total / weights);
      features[i] = db;
      peak = Math.max(peak, db);
    }
    if (!Number.isFinite(peak) || peak < -90) return null;
    // 只保留峰值以下 36 dB 内的轮廓，抑制编码底噪。
    for (let i = 0; i < 32; i++) features[i] = Math.max(peak - 36, features[i]);
    return fingerprint(features, 0.8, true);
  }

  function frameFingerprint(video, ctx, features, left = 0, top = 0, w = video.videoWidth, h = video.videoHeight) {
    // 避开边框、角标与常见字幕区。将灰度降采样为 8 × 4 格。
    ctx.drawImage(video, left + w / 16, top + h / 8, w * 7 / 8, h * 3 / 4, 0, 0, 32, 16);
    const pixels = ctx.getImageData(0, 0, 32, 16).data;
    ctx.clearRect(0, 0, 32, 16);
    features.fill(0);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 32; x++) {
        const i = (y * 32 + x) * 4;
        features[(y >> 2) * 8 + (x >> 2)] +=
          (pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114) / 16;
      }
    }
    return fingerprint(features, 8);
  }

  class BiliOpedSampler {
    static previewHash(bitmap, ctx, left, top, width, height) {
      return frameFingerprint(bitmap, ctx, new Float64Array(32), left, top, width, height);
    }

    constructor(video) {
      this.video = video;
      this.src = video.currentSrc;
      this.features = new Float64Array(32);
      this.pause = () => {
        if (this.context?.state === 'running') this.context.suspend().catch(() => {});
      };
      this.end = () => {
        this.stopAudio();
        this.audioAttempted = false;
      };
      video.addEventListener('pause', this.pause);
      video.addEventListener('ended', this.end);
      video.addEventListener('emptied', this.end);
    }

    startAudio() {
      this.audioAttempted = true;
      if (!globalThis.AudioContext || !this.video.captureStream) return;
      const stream = this.stream = this.video.captureStream();
      const track = stream.getAudioTracks()[0];
      // 丢弃不需要的视频轨和其他音轨，播放器本身的输出始终由站点控制。
      for (const other of stream.getTracks()) if (other !== track) other.stop();
      if (!track) {
        this.stream = null;
        return;
      }
      this.track = track;
      const context = this.context = new AudioContext();
      const source = this.source = context.createMediaStreamSource(new MediaStream([track]));
      const analyser = this.analyser = context.createAnalyser();
      analyser.fftSize = 16384;
      analyser.smoothingTimeConstant = 0;
      this.bins = new Float32Array(analyser.frequencyBinCount);
      const hzPerBin = context.sampleRate / analyser.fftSize;
      this.edges = Array.from({ length: 34 }, (_, i) => Math.round(100 * 64 ** (i / 33) / hzPerBin));
      source.connect(analyser); // 分析器不接扬声器，也不接录音节点。
    }

    readAudio() {
      if (!this.audioAttempted) this.startAudio();
      const context = this.context;
      if (!context) return null;
      if (this.track.readyState === 'ended') {
        this.stopAudio();
        return null;
      }
      if (context.state === 'suspended' && !this.resuming) {
        this.resuming = true;
        context.resume().catch(() => {}).finally(() => {
          if (this.context === context) this.resuming = false;
        });
      }
      if (context.state !== 'running' || this.track.muted) return null;
      const hash = audioFingerprint(this.analyser, this.bins, this.edges, this.features);
      this.bins.fill(-Infinity);
      return hash;
    }

    stopAudio() {
      this.source?.disconnect();
      this.analyser?.disconnect();
      for (const track of this.stream?.getTracks() || []) track.stop();
      this.context?.close().catch(() => {});
      this.stream = this.source = this.track = this.analyser = this.context = this.bins = null;
      this.resuming = false;
    }

    readFrame() {
      if (this.frameBlocked || !this.video.videoWidth || !this.video.videoHeight) return null;
      if (!this.ctx) {
        const canvas = document.createElement('canvas');
        canvas.width = 32;
        canvas.height = 16;
        this.ctx = canvas.getContext('2d', { willReadFrequently: true });
        this.ctx.imageSmoothingQuality = 'high';
      }
      return frameFingerprint(this.video, this.ctx, this.features);
    }

    sample() {
      const data = { a: null, v: null };
      const video = this.video;
      if (!video) return data;
      if (video.currentSrc !== this.src || video.srcObject || video.mediaKeys) {
        this.close();
        return data;
      }
      if (video.paused || video.ended || video.seeking || video.readyState < 2) return data;
      // 跨域、音轨不可用或画布被污染，任一通道失败都不影响另一通道。
      try { data.a = this.readAudio(); } catch { this.stopAudio(); }
      try { data.v = this.readFrame(); } catch {
        this.frameBlocked = true;
        this.ctx = null;
      }
      this.features.fill(0);
      return data;
    }

    close() {
      if (!this.video) return;
      this.video.removeEventListener('pause', this.pause);
      this.video.removeEventListener('ended', this.end);
      this.video.removeEventListener('emptied', this.end);
      this.stopAudio();
      this.src = '';
      this.video = this.ctx = this.features = null;
    }
  }

  globalThis.BiliOpedSampler = BiliOpedSampler;
})();

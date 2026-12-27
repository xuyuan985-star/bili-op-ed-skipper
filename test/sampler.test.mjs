import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../content/sampler.js', import.meta.url), 'utf8');
const distance = (a, b) => ((a ^ b) >>> 0).toString(2).replace(/0/g, '').length;
const isHash = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

function makeFixture({ audio = true, rate = 48000, denyAudio = false, denyVideo = false, failContext = false } = {}) {
  const status = { capture: 0, context: 0, frames: 0, close: 0, disconnects: 0, suspend: 0, resume: 0 };
  const track = () => ({ readyState: 'live', stop() { this.readyState = 'ended'; } });
  const audioTrack = track(), videoTrack = track();
  const video = Object.assign(new EventTarget(), {
    currentSrc: 'blob:local/test', readyState: 4, paused: false, ended: false, seeking: false,
    videoWidth: 320, videoHeight: 180, volume: 0.37, muted: false, currentTime: 1.5,
    captureStream() {
      status.capture++;
      if (denyAudio) throw new Error('security');
      return {
        getTracks: () => audio ? [videoTrack, audioTrack] : [videoTrack],
        getAudioTracks: () => audio ? [audioTrack] : [],
      };
    },
  });
  const signal = { gain: 0, offset: 0, center: 450, silent: false, black: false };
  const ctx = {
    drawImage() { status.frames++; },
    clearRect() {},
    getImageData() {
      if (denyVideo) throw new Error('security');
      const data = new Uint8ClampedArray(32 * 16 * 4);
      for (let i = 0; i < 512; i++) {
        const x = (i % 32) >> 2, y = i >> 7;
        const gray = signal.black ? 0 : 12 + (43 * x + 91 * y) % 180 + signal.offset;
        data.fill(gray, i * 4, i * 4 + 3);
        data[i * 4 + 3] = 255;
      }
      return { data };
    },
  };
  const document = { createElement: () => ({ getContext: () => ctx }) };
  const analyser = {
    get frequencyBinCount() { return this.fftSize / 2; },
    getFloatFrequencyData(bins) {
      for (let k = 0; k < bins.length; k++) {
        // 非音乐合成频谱。只考查粗频带与增益，不生成音频。
        const hz = rate * k / this.fftSize;
        const db = -40 - 80 * Math.abs(Math.log2(hz / signal.center));
        bins[k] = signal.silent ? -Infinity : Math.max(-98, db) + signal.gain;
      }
    },
    disconnect() { status.disconnects++; },
  };
  class AudioContext {
    constructor() {
      status.context++;
      this.state = 'running';
      this.sampleRate = rate;
    }
    createMediaStreamSource(stream) {
      if (failContext) throw new Error('not supported');
      assert.equal(stream.tracks.length, 1);
      assert.equal(stream.tracks[0], audioTrack);
      return { connect(n) { assert.equal(n, analyser); }, disconnect() { status.disconnects++; } };
    }
    createAnalyser() { return analyser; }
    async close() { this.state = 'closed'; status.close++; }
    async suspend() { this.state = 'suspended'; status.suspend++; }
    async resume() { this.state = 'running'; status.resume++; }
  }
  class MediaStream { constructor(tracks) { this.tracks = tracks; } }
  const sandbox = { AudioContext, MediaStream, document };
  runInNewContext(source, sandbox);
  const sampler = new sandbox.BiliOpedSampler(video);
  return { video, sampler, signal, status, audioTrack, videoTrack };
}

test('音量变化、亮度偏移和采样率变化不显著改变指纹，明显不同频谱可分辨', () => {
  const { sampler, signal } = makeFixture();
  const first = sampler.sample();
  assert.ok(isHash(first.a) && isHash(first.v));
  signal.gain = -22;
  signal.offset = 25;
  assert.equal(sampler.sample().a, first.a);
  assert.equal(sampler.sample().v, first.v);
  assert.ok(distance(makeFixture({ rate: 44100 }).sampler.sample().a, first.a) <= 4);
  signal.center = 2300;
  assert.ok(distance(first.a, sampler.sample().a) >= 9);
});

test('黑屏、静音、音轨暂不可用时返回缺失信号，可在恢复后重新采样', () => {
  const { sampler, signal, audioTrack } = makeFixture();
  signal.black = signal.silent = true;
  assert.deepEqual({ ...sampler.sample() }, { a: null, v: null });
  signal.black = signal.silent = false;
  audioTrack.muted = true;
  const resumed = sampler.sample();
  assert.equal(resumed.a, null);
  assert.ok(isHash(resumed.v));
  audioTrack.muted = false;
  assert.ok(isHash(sampler.sample().a));
});

test('跨域、无音轨和音频初始化失败时逐路降级，阻止高频重试', () => {
  for (const options of [{ denyAudio: true }, { audio: false }, { failContext: true }]) {
    const { sampler, status, videoTrack, audioTrack } = makeFixture(options);
    for (let i = 0; i < 3; i++) {
      const frame = sampler.sample();
      assert.equal(frame.a, null);
      assert.ok(isHash(frame.v));
    }
    assert.equal(status.capture, 1);
    if (!options.denyAudio) assert.equal(videoTrack.readyState, 'ended');
    if (options.failContext) {
      assert.equal(status.close, 1);
      assert.equal(audioTrack.readyState, 'ended');
    }
  }
  const { sampler, status } = makeFixture({ denyVideo: true });
  assert.equal(sampler.sample().v, null);
  assert.ok(isHash(sampler.sample().a));
  assert.equal(status.frames, 1);
});

test('暂停、跳转和加载中不分析。恢复后复用 AudioContext，关闭时断开所有流', () => {
  const { video, status, sampler, audioTrack, videoTrack } = makeFixture();
  for (const [key, value] of [['readyState', 1], ['seeking', true], ['paused', true], ['ended', true]]) {
    const old = video[key];
    video[key] = value;
    assert.deepEqual({ ...sampler.sample() }, { a: null, v: null });
    video[key] = old;
  }
  assert.equal(status.context, 0);
  assert.equal(status.frames, 0);
  sampler.sample();
  assert.equal(videoTrack.readyState, 'ended');
  assert.equal(audioTrack.readyState, 'live');
  video.paused = true;
  video.dispatchEvent(new Event('pause'));
  assert.equal(status.suspend, 1);
  video.paused = false;
  sampler.sample();
  sampler.sample();
  assert.equal(status.resume, 1);
  assert.equal(status.context, 1);
  sampler.close();
  sampler.close();
  assert.equal(audioTrack.readyState, 'ended');
  assert.equal(status.close, 1);
  assert.equal(status.disconnects, 2);
  assert.deepEqual({ ...sampler.sample() }, { a: null, v: null });
  assert.deepEqual([video.volume, video.muted, video.currentTime], [0.37, false, 1.5]);
});

test('媒体源切换、受保护媒体和实时流不再读取，也不干预原播放', () => {
  for (const property of ['mediaKeys', 'srcObject', 'currentSrc']) {
    const { video, status, sampler } = makeFixture();
    video[property] = property === 'currentSrc' ? 'blob:local/next' : {};
    assert.deepEqual({ ...sampler.sample() }, { a: null, v: null });
    assert.equal(status.capture, 0);
    assert.equal(status.frames, 0);
  }
  const { video, status, sampler } = makeFixture();
  sampler.sample();
  video.currentSrc = 'blob:next';
  sampler.sample();
  assert.equal(status.close, 1);
  assert.equal(status.frames, 1);
});

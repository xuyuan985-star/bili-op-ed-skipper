import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import '../lib/parse.js';
import '../lib/rules.js';
import '../lib/fingerprint.js';
import '../content/engine.js';
import '../content/learning.js';

const { Matcher, side, plausible, distance } = globalThis.BiliOpedFingerprint;
const { SETTINGS_DEFAULTS } = globalThis.BiliOpedParse;
const group = 'collection:12';
const key = 'v:bvexample:p1';
const duration = 600;

// 可复现的合成比特串，不使用任何真实录音或图像。
function pattern(i) {
  let value = Math.imul(i + 333, 0x21f0aaad);
  value = Math.imul(value ^ value >>> 16, 0x735a2d97);
  return (value ^ value >>> 15) >>> 0;
}

function episode(cid, from, channel = 1, span = 36, seed = 0) {
  const rows = [];
  for (let i = Math.max(0, from * 2 - 16); i < Math.min(duration * 2, (from + span) * 2 + 16); i++) {
    const index = i - from * 2;
    const shared = index >= 0 && index < span * 2;
    const value = pattern(shared ? index + seed : i + 20000 * cid);
    const row = [i, null, null];
    row[channel] = (value ^ (cid === 1 ? 0 : 0x302)) >>> 0;
    rows.push(row);
  }
  return { group, cid: String(cid), duration, rows, key: key.replace('p1', 'p' + cid) };
}

function session(clip, history, marks = {}) {
  return new Matcher({ ...clip, history, marks });
}

function play(matcher, clip) {
  for (const row of clip.rows) {
    const result = matcher.push(row);
    if (result) return { ...result, observed: row[0] / 2 };
  }
  return matcher.ended();
}

test('时间格限制在首尾，长度和位置必须可信', () => {
  assert.equal(side(400, 3000), 'op');
  assert.equal(side(601, 3000), '');
  assert.equal(side(5500, 3000), 'ed');
  assert.equal(side(0, 59), '');
  assert.equal(distance(0, 0xffffffff), 32);
  assert.equal(distance(0xff, 0x3f), 2);
  assert.ok(!plausible({ type: 'op', from: 0, to: 8 }, duration));
  assert.ok(!plausible({ type: 'ed', from: 500, to: 610 }, duration));
  assert.ok(!plausible({ type: 'op', from: 130, to: 160 }, duration));
});

for (const [channel, signal] of [[1, 'audio'], [2, 'visual']]) {
  for (const [type, starts] of [['op', [4, 37, 11]], ['ed', [550, 528, 531]]]) {
    test(signal + ' ' + type + ' 跨三集自动学习，根据实际偏移提前预测，保留额外剧情', () => {
      const [a, b, c] = starts.map((from, i) => episode(i + 1, from, channel));
      assert.equal(play(session(a, []), a), null);
      const pair = play(session(b, [a]), b);
      assert.equal(pair.type, type);
      assert.equal(pair.predicted, false);
      assert.equal(pair.signal, signal);
      assert.equal(pair.from, starts[1]);
      assert.equal(pair.to, starts[1] + 36);
      assert.ok(pair.observed >= pair.to);
      b.learned = [pair];
      const match = play(session(c, [a, b]), c);
      assert.equal(match.predicted, true);
      assert.equal(match.from, starts[2]);
      assert.equal(match.to, starts[2] + 36 - (signal === 'audio' ? 0.5 : 0));
      assert.ok(match.observed < match.to - 15);
    });
  }
}

test('首集有人工边界可在第二集辨认，允许少量缺帧及时间偏移', () => {
  const a = episode(1, 7);
  const b = episode(2, 37);
  b.rows = b.rows.filter(([bin]) => bin % 9 !== 0);
  const result = play(session(b, [a], { [key]: { op: { from: 7, to: 43 } } }), b);
  assert.equal(result.predicted, true);
  assert.equal(result.to, 73);
  assert.equal(result.from, 37);
});

test('静音、静止画面、短循环和无关信号不能产生模板', () => {
  for (const generate of [() => null, () => 0x88888888, (bin) => pattern(bin % 3)]) {
    const a = episode(1, 9);
    const b = episode(2, 15);
    for (const clip of [a, b]) clip.rows.forEach((row) => { row[1] = generate(row[0]); });
    assert.equal(play(session(b, [a]), b), null);
  }
  const b = episode(2, 10, 1, 36, 18000);
  assert.equal(play(session(b, [episode(1, 4)]), b), null);
});

test('历史只接受同组其他 cid，当前视频反复播放不能自我学习', () => {
  const b = episode(2, 15);
  for (const a of [b, { ...episode(1, 4), group: 'collection:13' }]) {
    assert.equal(play(session(b, [a]), b), null);
  }
});

test('参考片段中途停止或本集拖动，不能把截断处当作结尾', () => {
  const a = episode(1, 7);
  const b = episode(2, 8);
  const incomplete = { ...a, rows: a.rows.filter(([bin]) => bin < 60) };
  assert.equal(play(session(b, [incomplete]), b), null);
  const matcher = session(b, [a]);
  for (const row of b.rows.filter(([bin]) => bin < 60 || bin >= 88)) assert.equal(matcher.push(row), null);
});

test('两集都自然播放到最后的 ED 可以学习，提前关闭不算完整', () => {
  const a = episode(1, 564);
  const b = episode(2, 564);
  const matcher = session(b, [a]);
  for (const row of b.rows) assert.equal(matcher.push(row), null);
  const end = matcher.ended();
  assert.equal(end.type, 'ed');
  assert.equal(end.to, 600);
});

test('延长确认复核贴近自然结尾的片尾中段，保护临时替换后半段的彩蛋', () => {
  for (const channel of [1, 2]) {
    const a = episode(1, 576, channel, 24);
    const b = episode(2, 576, channel, 24);
    b.learned = [play(session(b, [a]), b)];
    const check = clip => play(new Matcher({ ...clip, history: [a, b], cautious: true }), clip);
    const special = episode(3, 576, channel, 12);
    assert.ok(!check(special)?.predicted);
    const full = check(episode(4, 576, channel, 24));
    assert.equal(full?.predicted, true);
    assert.ok(full.observed >= 588 && full.observed < 592);
    assert.equal(full.to, duration);
  }
});

test('对同一前缀给出冲突终点的模板，不能提前跳转', () => {
  const a = episode(1, 0), b = episode(2, 12), c = episode(3, 25);
  const labels = { [a.key]: { op: { from: 0, to: 33 } }, [b.key]: { op: { from: 12, to: 32 } } };
  const matcher = session(c, [a, b], labels);
  for (const row of c.rows) assert.equal(matcher.push(row), null);
});

test('启用提示只展示候选，人工和明确章节优先于自动指纹', () => {
  const media = globalThis.BiliOpedParse.parseMedia('https://www.bilibili.com/video/BV123');
  const match = { type: 'op', from: 12, to: 44, signal: 'audio', predicted: true };
  const select = (mode, options = {}) => globalThis.BiliOpedRules.selectSegments({
    media, duration, fingerprints: [match], settings: { ...SETTINGS_DEFAULTS, ugcFingerprint: mode, ugcChapters: 'auto' },
    ...options,
  });
  assert.deepEqual(select('off'), []);
  assert.equal(select('suggest')[0].src, 'audioHint');
  assert.equal(select('auto')[0].src, 'audio');
  assert.equal(select('cautious')[0].src, 'audio');
  assert.equal(select('auto', { local: { op: { from: 2, to: 27 } } })[0].src, 'manual');
  assert.equal(select('auto', { info: { chapters: [{ content: 'OP', from: 1, to: 33 }] } })[0].src, 'chapter');
  const video = { currentTime: 24, duration, readyState: 4 };
  const engine = new globalThis.BiliOpedEngine({ send: () => 'none', notify() {}, current: () => true });
  engine.step(video, select('suggest'), SETTINGS_DEFAULTS, false);
  assert.equal(video.currentTime, 24);
  match.predicted = false;
  engine.step(video, select('auto'), SETTINGS_DEFAULTS, false);
  assert.equal(video.currentTime, 24);
  match.predicted = true;
  engine.step(video, select('auto'), SETTINGS_DEFAULTS, false);
  assert.equal(video.currentTime, 44);
});

function harness(t, alias, history = [], load = { ok: true, epoch: 3, history }, options = {}) {
  const calls = [], updates = [];
  const before = globalThis.BiliOpedSampler;
  globalThis.BiliOpedSampler = class {
    sample() { return { a: pattern(Math.floor(video.currentTime * 2)), v: null }; }
    close() { this.released = true; }
  };
  t.after(() => { globalThis.BiliOpedSampler = before; });
  const video = { duration: 120, paused: false, readyState: 4, currentTime: 0.2, currentSrc: 'blob:offline' };
  let live = true;
  const learner = new globalThis.BiliOpedLearning({
    video, media: { id: 'BVExample', page: 1, key }, info: { cid: 51 }, alias, marks: {},
    current: () => live, update: (r) => updates.push(r),
    lookup: async (msg) => {
      calls.push(msg);
      if (msg.cmd === 'getVideoGroup') return { ok: false };
      if (msg.cmd === 'getPreview') return options.response;
      return msg.action === 'load' ? load : { ok: true };
    },
    preview: options.preview, cautious: options.cautious,
  });
  return { learner, calls, updates, video, leave: () => { live = false; } };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('P2 加载历史后清空 P1 的手动标记，旧边界不能再触发自动跳转', async () => {
  // 从页面存储事件一直跑到真实跳转引擎。两次使用相同合成信号，只有清空标记这一步不同。
  const scripts = ['learning', 'content'].map(name =>
    readFileSync(new URL('../content/' + name + '.js', import.meta.url), 'utf8')).join('\n');
  for (const clear of [false, true]) {
    const marks = { [key]: { op: { from: 7, to: 43 } } };
    const video = { duration, closest: () => null, currentTime: 0, currentSrc: 'blob:offline', paused: false, readyState: 4 };
    const timers = new Map();
    let onChange, sample, segment, loaded = false;
    runInNewContext(scripts, {
      URL, AbortController, performance, location: { href: 'https://www.bilibili.com/video/BVExample?p=2' },
      document: { getElementsByTagName: () => [video], addEventListener() {} }, window: { addEventListener() {} },
      setInterval(fn, ms) { timers.set(ms, fn); return ms; },
      clearInterval(ms) { timers.delete(ms); },
      BiliOpedParse: globalThis.BiliOpedParse, BiliOpedRules: globalThis.BiliOpedRules,
      BiliOpedFingerprint: globalThis.BiliOpedFingerprint,
      BiliOpedEngine: class extends globalThis.BiliOpedEngine {
        constructor(options) { super({ ...options, send: () => 'none' }); }
      },
      BiliOpedPanel: class { render(state) { segment = state.segments[0]; } notify() {} },
      BiliOpedSampler: class { sample() { return { a: sample, v: null }; } close() {} },
      chrome: {
        runtime: {
          id: 'offline', onMessage: { addListener() {} },
          sendMessage(msg, reply) {
            if (msg.cmd === 'getSkip') reply({ ok: true, kind: 'video', cid: 2, duration, chapters: [] });
            else if (msg.cmd === 'getVideoGroup') reply({ ok: true, group });
            else if (msg.action === 'load') {
              loaded = true;
              reply({ ok: true, epoch: 0, history: [episode(1, 7)] });
            } else reply({ ok: true });
          },
        },
        storage: {
          sync: { get: (_, reply) => reply({ ugcFingerprint: 'auto', ugcPreview: false }) },
          local: { get: (_, reply) => reply({ marks }) },
          onChanged: { addListener(fn) { onChange = fn; } },
        },
      },
    });
    await settle();
    timers.get(250)();
    await settle();
    assert.ok(loaded);
    if (clear) onChange({ marks: { oldValue: marks, newValue: {} } }, 'local');
    await settle();
    let jump = null;
    for (const [bin, audio] of episode(2, 37).rows) {
      const time = bin / 2 + 0.2;
      video.currentTime = time;
      sample = audio;
      timers.get(100)();
      timers.get(250)();
      if (video.currentTime !== time) {
        jump = video.currentTime;
        break;
      }
    }
    assert.equal(jump, clear ? null : 73);
    assert.equal(segment?.src, clear ? 'audioHint' : 'audio');
  }
});

test('查询合集失败时仅在同一投稿内学习，只写入时间格和两个指纹', async (t) => {
  const { learner, video, calls } = harness(t, '');
  await settle();
  assert.equal(calls[1].group, 'post:BVExample');
  for (let i = 0; i < 8; ++i) {
    video.currentTime = 0.2 + i / 2;
    learner.poll();
    learner.poll();
  }
  const msg = calls.at(-1);
  assert.equal(msg.action, 'save');
  assert.equal(msg.epoch, 3);
  assert.equal(msg.rows.length, 8);
  assert.deepEqual(msg.rows[0], [0, pattern(0), null]);
  const sampler = learner.sampler;
  video.currentTime = 60.2;
  learner.poll();
  assert.equal(sampler.released, true);
  assert.equal(learner.sampler, null);
  assert.equal(calls.length, 3);
  learner.close();
});

test('自定义系列不请求合集，不同分 P 只在播放、未拖动时采样', async (t) => {
  const { learner, calls, video } = harness(t, '纪录片 第一季');
  await settle();
  assert.equal(calls[0].group, 'custom:纪录片 第一季');
  video.paused = true;
  learner.poll();
  video.paused = false;
  video.seeking = true;
  learner.poll();
  assert.equal(learner.rows.length, 0);
  video.seeking = false;
  learner.poll();
  learner.close(false);
  assert.equal(calls.length, 1);
  assert.equal(learner.rows.length, 0);
});

test('加载期间离开页面或清空指纹，旧记录不匹配也不写回', async (t) => {
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });
  const { learner, calls, leave, updates } = harness(t, '科普', [], result);
  learner.poll();
  leave();
  learner.close(false);
  finish({ ok: true, epoch: 3, history: [] });
  await settle();
  assert.equal(learner.matcher, undefined);
  assert.deepEqual(updates, []);
  assert.equal(calls.length, 1);
});

test('存储失败时释放采样器，不再采集且不干扰播放', async (t) => {
  const { learner, calls, video } = harness(t, '科普', [], { ok: false });
  learner.poll();
  const sampler = learner.sampler;
  await settle();
  assert.ok(learner.closed && sampler.released);
  learner.poll();
  assert.equal(calls.length, 1);
  assert.equal(video.currentTime, 0.2);
});

for (const channel of [1, 2]) {
  test('没预览图时核实第八秒之后的内容，两种模式都拒绝短前缀 · ' + channel, () => {
    const a = episode(1, 0, channel);
    const marks = { [key]: { op: { from: 0, to: 36 } } };
    const check = (b, cautious) => play(new Matcher({ ...b, marks, history: [a], cautious }), b);
    const b = episode(2, 12, channel);
    assert.equal(check(b, false).observed, 20.5);
    assert.equal(check(b, true).observed, 20.5);
    for (const span of [4, 6, 8]) {
      const partial = episode(2, 12, channel, span);
      assert.equal(check(partial, false), null);
      assert.equal(check(partial, true), null);
    }
  });
}

test('9 秒动画可学习，短片头在延长确认时不提前跳', () => {
  const [a, b, c] = [16, 32, 70].map((from, i) => episode(i + 1, from, 2, 9));
  const pair = play(session(b, [a]), b);
  assert.equal(pair.to, 41);
  b.learned = [pair];
  assert.equal(play(session(c, [b]), c).to, 79);
  assert.equal(play(new Matcher({ ...c, history: [b], cautious: true }), c), null);
});

test('中途短暂转黑不截断模板，完整观察到分岔才确定终点', () => {
  const a = episode(1, 0, 2), b = episode(2, 8, 2);
  a.rows = a.rows.filter(([bin]) => bin < 29 || bin > 32);
  b.rows = b.rows.filter(([bin]) => bin < 45 || bin > 48);
  const pair = play(session(b, [a]), b);
  assert.equal(pair.to, 44);
  assert.equal(pair.predicted, false);
});

test('短边界模板缺一帧也能否决同一前缀的长跳转', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2), c = episode(3, 0, 2);
  const marks = { [a.key]: { op: { from: 0, to: 36 } }, [b.key]: { op: { from: 0, to: 10 } } };
  for (const missing of [0, 5, 8]) {
    const incomplete = { ...b, rows: b.rows.filter(([bin]) => bin !== missing) };
    assert.equal(play(session(c, [a, incomplete], marks), c), null);
  }
});

test('二至十二秒周期的模板不能当作唯一匹配的正片边界', () => {
  for (const period of [4, 5, 6, 8, 10, 12, 16, 20, 24]) {
    const a = episode(1, 0, 2), b = episode(2, 0, 2);
    for (const clip of [a, b]) for (const row of clip.rows) {
      if (row[0] < 72) row[2] = pattern(row[0] % period);
    }
    const marks = { [key]: { op: { from: 0, to: 36 } } };
    assert.equal(play(session(b, [a], marks), b), null);
    assert.equal(play(session(b, [a]), b), null);
  }
});

test('高动态镜头允许零散缺帧，但不能跨过用户拖动累计证据', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2);
  const marks = { [key]: { op: { from: 0, to: 36 } } };
  b.rows = b.rows.filter(([i]) => i < 16 && ![1, 3, 6, 9, 12].includes(i));
  for (const row of b.rows) row[2] = a.rows[row[0]][2];
  assert.equal(play(session(b, [a], marks), b), null);
  const checked = session(b, [a], marks);
  checked.setPreview([[24, pattern(48)]]);
  assert.ok(play(checked, b)?.predicted);
  const m = session(b, [a], marks);
  m.setPreview([[24, pattern(48)]]);
  for (const row of b.rows) {
    if (row[0] === 8) m.interrupt();
    assert.equal(m.push(row), null);
  }
});

test('片尾换页特例只匹配两集都紧贴结尾的字幕，保护片后剧情', () => {
  const a = episode(1, 560, 2, 40);
  a.learned = [{ type: 'ed', from: 560, to: 600, signal: 'visual', peer: '22' }];
  const b = episode(2, 560, 2, 40);
  const c = episode(3, 550, 2, 40);
  for (const [clip, start] of [[a, 560], [b, 560], [c, 550]]) {
    for (const row of clip.rows) {
      const i = row[0] - start * 2;
      if (i >= 0) row[2] = pattern(Math.floor(i / 4));
    }
  }
  b.rows = b.rows.filter(([i]) => i < 1135);
  c.rows = c.rows.filter(([i]) => i < 1115);
  assert.equal(play(session(b, [a]), b)?.to, 600);
  assert.equal(play(session(c, [a]), c), null);
});

test('只有 8.5 秒的短模板丢一帧也不能把四秒背景循环用作跳转依据', () => {
  const a = episode(1, 0, 2, 8.5), b = episode(2, 0, 2, 8.5);
  for (const clip of [a, b]) for (const row of clip.rows) {
    if (row[0] < 17) row[2] = pattern(row[0] % 8);
  }
  a.rows = a.rows.filter(([bin]) => bin !== 8);
  assert.equal(play(session(b, [a], { [key]: { op: { from: 0, to: 8.5 } } }), b), null);
});

test('短片头历史在延长确认时仍能阻止误用同开场的长模板', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2), c = episode(3, 0, 2);
  const marks = { [a.key]: { op: { from: 0, to: 9 } }, [b.key]: { op: { from: 0, to: 17.5 } } };
  const cautious = (history) => play(new Matcher({ ...c, history, marks, cautious: true }), c);
  assert.equal(cautious([b]).to, 17.5);
  assert.equal(cautious([a, b]), null);
  assert.equal(cautious([b, a]), null);
  // 第三集结束时也不能将长模板写入学习库。
  const d = episode(4, 0, 2, 17.5);
  assert.equal(play(new Matcher({ ...d, history: [a, b], marks: { [a.key]: marks[a.key] }, cautious: true }), d), null);
});

test('不同讲解画面共用音轨时禁止只凭音频跳转，画面不可读时仍可识别', () => {
  const a = episode(1, 0), b = episode(2, 0);
  const marks = { [a.key]: { op: { from: 0, to: 36 } } };
  for (const row of a.rows) row[2] = pattern(5000 + row[0]);
  for (const row of b.rows) row[2] = pattern(20000 + row[0]);
  for (const cautious of [true, false]) {
    assert.equal(play(new Matcher({ ...b, history: [a], marks, cautious }), b), null);
  }
  for (const row of b.rows) row[2] = null;
  assert.equal(play(session(b, [a], marks), b).signal, 'audio');
});

test('快切镜头的错帧要由另一集独立佐证，不能用同一个 cid 投两票', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2), c = episode(3, 0, 2);
  const marks = { [a.key]: { op: { from: 0, to: 36 } } };
  for (const i of [1, 6, 9, 10, 13, 15]) a.rows[i][2] = (a.rows[i][2] ^ 0xcccccccc) >>> 0;
  c.rows = c.rows.slice(0, 18);
  assert.equal(play(session(c, [a, { ...b, cid: a.cid }], marks), c), null);
  assert.equal(play(session(c, [a, b], marks), c)?.to, 36);
  assert.equal(play(new Matcher({ ...c, history: [a, b], marks, cautious: true }), c), null);
});

function credits(cid, tail = 0) {
  const start = duration - 36 - tail;
  const clip = episode(cid, start, 2);
  for (const row of clip.rows) {
    const i = row[0] - start * 2;
    if (i >= 0 && i < 72) {
      const page = Math.floor(i / 18);
      row[2] = (pattern(4000 + page) ^ [0, 1, 2, 0][i % 4]) >>> 0;
    }
  }
  return clip;
}

test('低动态字幕要求两份完整历史和本集的入场转场，识别后至少还留有时间跳', () => {
  const a = credits(1), b = credits(2), c = credits(3);
  const result = play(session(c, [a, b]), c);
  assert.equal(result?.predicted, true);
  assert.equal(result?.to, duration);
  assert.ok(result.observed >= 568 && result.observed <= 570);
  assert.equal(play(session(c, [a]), c), null);
  const incomplete = { ...b, rows: b.rows.slice(0, -3) };
  assert.equal(play(session(c, [a, incomplete]), c), null);
  assert.equal(play(new Matcher({ ...c, history: [a, b], cautious: true }), c), null);
  // 片尾后多出正片时，不得把字幕推进到自然结束。
  const special = credits(4, 12);
  assert.equal(play(session(special, [a, b]), special)?.predicted ?? false, false);
});

test('静止尾卡、共同片尾前的同一短循环、明确的人工片尾后剧情不推断至全片结尾', () => {
  const a = credits(1), b = credits(2), c = credits(3);
  const marks = { [a.key]: { ed: { from: 564, to: 582 } } };
  const result = play(session(c, [a, b], marks), c);
  assert.ok(!result || result.to <= 582);
  for (const period of [1, 4, 16, 24]) {
    for (const clip of [a, b, c]) for (const row of clip.rows) {
      if (row[0] >= 1128) row[2] = pattern(row[0] % period);
    }
    assert.equal(play(session(c, [a, b]), c), null);
  }
});

test('快速模式用后段预览核实同一偏移，不能用开头、终点或正文当证据', () => {
  const a = episode(1, 0, 2), b = episode(2, 12, 2);
  const marks = { [key]: { op: { from: 0, to: 36 } } };
  const check = (frames, clip = b) => {
    const matcher = session(clip, [a], marks);
    assert.ok(matcher.needsPreview());
    matcher.setPreview(frames);
    return play(matcher, clip);
  };
  assert.equal(check([[32, pattern(40)]]).observed, 16);
  assert.equal(check([[18, pattern(12)], [48, a.rows[72][2]], [49, a.rows[74][2]]]).observed, 20.5);
  assert.equal(check([[47.5, a.rows[72][2]]]).observed, 20.5);
  assert.equal(check([[NaN, 2], [32, -1], [32, 2 ** 32], null]).observed, 20.5);
  assert.equal(check([[32, pattern(40)]], episode(2, 12, 2, 36, 600)), null);
  const short = episode(2, 12, 2, 6);
  assert.equal(check([[28, pattern(32)], [32, pattern(799)], [36, pattern(851)], [40, pattern(953)]], short), null);
  assert.equal(session(b, [a]).needsPreview(), false);
  assert.equal(new Matcher({ ...b, history: [a], marks, cautious: true }).needsPreview(), false);
});

test('开场从旧模板中途开始、分岔后偶尔命中一格，都不足以跳到长片头终点', () => {
  for (const ch of [1, 2]) {
    const a = episode(1, 0, ch);
    const marks = { [key]: { op: { from: 0, to: 36 } } };
    const b = episode(2, 12, ch, 6);
    for (let k = 0; k < 12; k++) b.rows[16 + k][ch] = a.rows[8 + k][ch];
    assert.equal(play(session(b, [a], marks), b), null);
    const c = episode(3, 0, ch, 8);
    c.rows[17][ch] = a.rows[17][ch];
    assert.equal(play(session(c, [a], marks), c), null);
  }
});

test('重复开场画面配不同解说时，即使预览吻合也不自动跳', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2);
  for (const row of a.rows) row[1] = pattern(4000 + row[0]);
  for (const row of b.rows) row[1] = pattern(10000 + row[0]);
  const m = session(b, [a], { [key]: { op: { from: 0, to: 36 } } });
  m.setPreview([[16, pattern(32)], [24, pattern(48)]]);
  assert.equal(play(m, b), null);
});

test('轻微超限的噪声只佐证强对齐，不能独立学习或放行更大误差', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2);
  const marks = { [key]: { op: { from: 0, to: 36 } } };
  b.rows = b.rows.slice(0, 21);
  for (const bits of [6, 7]) {
    for (const row of b.rows) row[2] = (pattern(row[0]) ^ (row[0] % 3 === 1 ? (1 << bits) - 1 : 15)) >>> 0;
    assert.equal(!!play(session(b, [a], marks), b)?.predicted, bits === 6);
    assert.equal(play(session(b, [a]), b), null);
  }
});

test('加载历史时拖动，之前的样本仍可保存，但不能拼接为连续命中', async (t) => {
  const a = { ...episode(1, 0), group: 'custom:科普', learned: [{ type: 'op', from: 0, to: 20, peer: '3' }] };
  const { learner, video, calls, updates } = harness(t, '科普', [a]);
  for (let i = 0; i <= 18; i++) {
    if (i === 10) learner.interrupt();
    if (i >= 10 && i < 13) continue;
    video.currentTime = 0.2 + i / 2;
    learner.poll();
  }
  await settle();
  assert.equal(calls.at(-1).rows.length, 16);
  assert.deepEqual(updates, []);
});

test('只为可用的画面模板异步取预览，切走后不接收迟到的结果', async (t) => {
  const a = { ...episode(1, 0, 2), group: 'custom:科普', learned: [{ type: 'op', from: 0, to: 20, peer: '3' }] };
  for (const [history, options] of [[[a], {}], [[], { preview: true }], [[a], { preview: true, cautious: true }]]) {
    const { calls } = harness(t, '科普', history, undefined, options);
    await settle();
    assert.ok(!calls.some(c => c.cmd === 'getPreview'));
  }
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const { learner, calls, leave } = harness(t, '科普', [a], undefined, { preview: true, response });
  await settle();
  assert.deepEqual(calls.at(-1), { cmd: 'getPreview', media: { id: 'BVExample', cid: '51', duration: 120 } });
  assert.ok(learner.matcher);
  leave();
  finish({ ok: true, frames: [[16, pattern(32)]] });
  await settle();
  assert.deepEqual(learner.matcher.preview, []);
});

test('换页造成的中途分岔先等共同片尾，未确认只在自然结束后学习', () => {
  const a = credits(1), b = credits(2), c = credits(3);
  const temporary = { seg: { type: 'ed', from: 550, to: 563, signal: 'visual', peer: '1' }, predicted: false, hits: 21 };
  for (const end of ['match', 'interrupt', 'ended']) {
    const m = session(c, [a, b]);
    m.push(c.rows[0]);
    assert.ok(m.ending.pairs.length);
    assert.equal(m.choose([temporary]), null);
    if (end === 'match') {
      const result = play(m, c);
      assert.equal(result.predicted, true);
      assert.equal(result.to, duration);
    } else if (end === 'interrupt') {
      m.interrupt();
      assert.equal(m.ended(), null);
    } else {
      assert.equal(m.ended().to, 563);
      assert.equal(m.ended(), null);
    }
  }
});

test('演播室相同布景不能折抵动画开始后的确认时间，音轨匹配也受约束', () => {
  const a = episode(1, 0, 2), b = episode(2, 0, 2);
  const marks = { [key]: { op: { from: 0, to: 36 } } };
  for (const clip of [a, b]) {
    for (const row of clip.rows) {
      const i = row[0];
      row[1] = pattern(900 + i);
      // 布景持续六秒，主持人略有移动，之后明显切镜。
      if (i < 12) row[2] = (pattern(12) ^ 0xffffffff ^ (1 << i)) >>> 0;
    }
  }
  const full = play(session(b, [a], marks), b);
  assert.equal(full.to, 36);
  assert.equal(full.observed, 14.5);
  for (const row of b.rows.slice(28)) {
    row[1] = pattern(3000 + row[0]);
    row[2] = pattern(5000 + row[0]);
  }
  for (const cautious of [false, true]) {
    assert.equal(play(new Matcher({ ...b, marks, history: [a], cautious }), b), null);
  }
});

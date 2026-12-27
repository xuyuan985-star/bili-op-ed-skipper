import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

// 离线压力测试，仅生成 32 位特征值。每个算法读取相同的合成样本和标签。
// node test/speed-bench.mjs [--json] [--trials 8] [旧版.js] [新版.js]
const files = [];
let trials = 8, json = false, cautious = false;
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--json') json = true;
  else if (arg === '--cautious') cautious = true;
  else if (arg === '--trials') trials = Number(process.argv[++i]);
  else if (arg.startsWith('--')) throw new Error('未知选项 ' + arg);
  else files.push(arg);
}
if (!Number.isInteger(trials) || trials < 2 || trials > 500 || trials % 2) {
  throw new Error('--trials 必须是 2 到 500 之间的偶数，保证 OP 和 ED 样本等量');
}
if (!files.length) files.push(fileURLToPath(new URL('../lib/fingerprint.js', import.meta.url)));

const tests = [
  ...['audio', 'visual', 'both'].flatMap((channel) => ['clean', 'mild', 'strong'].map((noise) => ({
    label: channel + '/' + noise, positive: true, channel, noise,
  }))),
  { label: 'unrelated' },
  { label: 'static', period: 1 },
  { label: 'loop-1s', period: 2 },
  { label: 'loop-2s', period: 4 },
  ...[2, 4, 6, 8].map((prefix) => ({ label: 'same-' + prefix + 's', prefix })),
  { label: 'same-audio-4s', prefix: 4, channel: 'audio' },
  { label: 'same-visual-4s', prefix: 4, channel: 'visual' },
];

function bits(n) {
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

function perturb(value, seed, count) {
  // 随机起点加奇数步长，保证翻转恰好 count 个不同的比特。
  const step = ((seed >>> 5) & 31) | 1;
  for (let i = 0; i < count; ++i) value ^= 1 << ((seed + i * step) & 31);
  return value >>> 0;
}

function episode(test, trial, part) {
  const type = trial % 2 === 0 ? 'op' : 'ed';
  const duration = 360 + bits(733 * trial + part + 1) % 241;
  const length = 22;
  const edge = [6, 17, 3][part] + (bits(19 * trial + part + 1) % 10) / 2;
  const from = type === 'op' ? edge : duration - edge - length;
  const cid = String(100 + part);
  const rows = [];
  const isTarget = part === 2;
  const available = test.channel || 'both';

  function feature(channel, t) {
    if (available !== 'both' && available !== channel) return null;
    const seed = trial * 20000 + (channel === 'audio' ? 0x31000000 : 0x51000000);
    const inRange = t >= 0 && t < length * 2;
    // 阴性中的同款短片头仅共享最初几秒。之后是不同正文，不能沿用参考集的长终点。
    // 循环阴性把同样的静帧或背景循环延续到正文，没有真实可跳的终点。
    const shares = isTarget && test.period ? t >= 0 :
      inRange && (!isTarget || test.positive || t < 2 * (test.prefix || 0));
    const frame = test.period ? t % test.period : t;
    const hash = bits(seed + (shares ? frame : (part + 1) * 1000 + t));
    if (!isTarget || !shares || !test.positive || test.noise === 'clean') return hash;
    const limit = channel === 'audio' ? 7 : 5;
    // 强扰动的约 25% 帧超过 1.5.0 的位差阈值，另有约 5% 的整格缺失。
    const rng = bits(seed + t + 9000);
    const flips = test.noise === 'mild' ? 1 + rng % 3 : limit - 2 + rng % 4;
    return perturb(hash, rng, flips);
  }

  for (let bin = Math.max(0, 2 * from - 12); bin < Math.min(2 * duration, 2 * (from + length) + 12); ++bin) {
    const t = bin - 2 * from;
    if (isTarget && test.noise === 'strong' && bits(955 + trial * 127 + t) % 20 === 0) continue;
    rows.push([bin, feature('audio', t), feature('visual', t)]);
  }
  return {
    clip: { cid, group: 'collection:42', key: 'v:bvbench:p' + (part + 1), duration, rows },
    truth: { type, from, to: from + length },
  };
}

function play(Matcher, clip, history, marks) {
  const matcher = new Matcher({ group: clip.group, cid: clip.cid, duration: clip.duration, history, marks, cautious });
  for (const row of clip.rows) {
    const result = matcher.push(row);
    if (result) return { ...result, time: row[0] / 2 + 0.25 };
  }
  const result = matcher.ended();
  return result ? { ...result, time: clip.duration } : null;
}

function classify(Matcher, mode, test, trial) {
  const first = episode(test, trial, 0);
  const target = episode(test, trial, 2);
  const history = [first.clip];
  const marks = {};
  let trained = true;
  if (mode === 'marked') {
    marks[first.clip.key] = { [first.truth.type]: first.truth };
  } else {
    const second = episode(test, trial, 1);
    const found = play(Matcher, second.clip, history, {});
    trained = !!found && !found.predicted;
    if (trained) {
      const { type, from, to, signal, peer } = found;
      second.clip.learned = [{ type, from, to, signal, peer }];
    }
    history.push(second.clip);
  }
  const result = play(Matcher, target.clip, history, marks);
  const triggered = result?.predicted && result.time >= result.from && result.time < result.to - 0.3;
  const { type, from, to } = target.truth;
  if (!triggered) return { trained, outcome: test.positive ? 'miss' : 'reject', type };
  const hit = test.positive && result.type === type && result.time >= from && result.time < to &&
    Math.abs(result.to - to) <= 1;
  return { trained, outcome: hit ? 'hit' : test.positive ? 'wrong' : 'falseSkip', type,
    delay: result.time - from };
}

function summarize(label, cases) {
  const count = (name) => cases.filter((x) => x.outcome === name).length;
  const delays = cases.filter((x) => x.outcome === 'hit').map((x) => x.delay).sort((a, b) => a - b);
  const percentile = (q) => delays[Math.ceil(q * delays.length) - 1] ?? null;
  return {
    label, n: cases.length, trained: cases.filter((x) => x.trained).length,
    hit: count('hit'), miss: count('miss'), wrong: count('wrong'),
    falseSkip: count('falseSkip'), reject: count('reject'), p50: percentile(0.5), p90: percentile(0.9),
  };
}

function evaluate(file) {
  const context = {};
  runInNewContext(readFileSync(resolve(file), 'utf8'), context, { filename: file });
  const { Matcher } = context.BiliOpedFingerprint;
  return ['marked', 'learned'].map((mode) => {
    const positive = [], negative = [];
    const rows = tests.map((test) => {
      const cases = Array.from({ length: trials }, (_, i) => classify(Matcher, mode, test, i));
      (test.positive ? positive : negative).push(...cases);
      return summarize(test.label, cases);
    });
    const byType = ['op', 'ed'].map((type) => ({
      type,
      positive: summarize('positive', positive.filter((c) => c.type === type)),
      negative: summarize('negative', negative.filter((c) => c.type === type)),
    }));
    return { file, mode, positive: summarize('positive', positive), negative: summarize('negative', negative), byType, rows };
  });
}

const results = files.flatMap(evaluate);
if (json) {
  console.log(JSON.stringify({
    synthetic: true, cautious, trials, timeUnit: 'seconds', measured: 'binMidpoint', targetLength: 22,
    endTolerance: 1, results,
  }, null, 2));
} else {
  console.log('离线合成指纹压力测试。已标记与三集自动学习分开统计，不能推断实站识别率。');
  console.log('每段 22 秒。命中须在段内触发且终点误差不超过 1 秒。');
  console.log('trained 表示有参考边界。wrong 表示阳性误跳，falseSkip 表示阴性误跳。');
  console.log('触发时间取命中首帧所在半秒格中点，P50 和 P90 只统计命中。短前缀之后为不同正文。');
  for (const { file, mode, positive, negative, rows } of results) {
    console.log('\n' + file + ' · ' + (mode === 'marked' ? '已标记边界' : '三集自动学习'));
    console.table([positive, negative, ...rows]);
  }
}

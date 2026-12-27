// node test/prefix-bench.mjs [--trials 8] [--seed 42] [--preview] [--cautious] [--json] [--current]
// 仅生成数值指纹。每对目标集共享完全相同的已播放前缀，分别接完整片头和不同正文。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';

const { values } = parseArgs({ options: {
  trials: { type: 'string', default: '8' }, seed: { type: 'string', default: '42' },
  cautious: { type: 'boolean' }, current: { type: 'boolean' }, json: { type: 'boolean' },
  preview: { type: 'boolean' },
} });
const trials = Number(values.trials), seed = Number(values.seed);
assert.ok(Number.isInteger(trials) && trials >= 1 && trials <= 100, '--trials 应为 1 到 100 之间的整数');
assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, '--seed 应为 32 位无符号整数');
const mode = values.cautious ? 'cautious' : 'auto';
const root = fileURLToPath(new URL('..', import.meta.url));
const base = '1d1f4b476f783730239b5facd6fafc23420e48d5';
const length = 22;
const channels = ['audio', 'visual', 'both'];

function load(previous) {
  const context = {};
  for (const file of ['lib/parse.js', 'lib/rules.js', 'lib/fingerprint.js', 'content/engine.js']) {
    // 浅克隆或无 .git 时可用 --current，只跑工作区版本。
    const source = previous ? execFileSync('git', ['show', base + ':' + file], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    }) : readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    runInNewContext(source, context, { filename: file });
  }
  return context;
}

// 固定种子，输入与算法版本及执行顺序无关。
function bits(x) {
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function episode(key, part, channel, shared, { noise = false, stop = Infinity, mismatch = '' } = {}) {
  const salt = bits(key + 10000 * (part + 1));
  const start = 8 + bits(salt) % 40;
  const duration = 360 + bits(salt + 1) % 200;
  const rows = [], frames = [];
  function hash(i, stream) {
    if (channel !== 'both' && channel !== stream) return null;
    const offset = stream === 'audio' ? 500 : 0;
    const common = i >= 0 && i < shared * 2 && stream !== mismatch;
    if (!common) return bits(salt + i + offset);
    const r = bits(salt + i + offset + 5000);
    // 半秒格错位、量化偏差和整格缺失独立施加到对应样本。
    const jitter = noise && r % 9 === 0 ? 1 : 0;
    let feature = bits(key + offset + i + jitter);
    if (noise) {
      const flips = 1 + (r >>> 8) % (stream === 'audio' ? 4 : 3);
      for (let k = 0; k < flips; k++) feature ^= 1 << ((r + 7 * k) % 32);
    }
    return feature >>> 0;
  }
  for (let i = -Math.min(start, 12); i < 2 * Math.min(stop, length + 6); i++) {
    // 在样本窗口内按绝对时间每 4 秒取一次预览，与实时采样丢格无关。
    const visual = hash(i, 'visual');
    if (values.preview && visual != null && (start + i) % 8 === 0) frames.push([(start + i) / 2, visual]);
    if (noise && bits(salt + i + 8000) % 16 === 0) continue;
    rows.push([start + i, hash(i, 'audio'), visual]);
  }
  const clip = { rows, group: 'collection:42', cid: String(part + 1), key: 'v:bvprefix:p' + (part + 1), duration };
  return { clip, frames, from: start / 2 };
}

// 有分岔历史表示用户曾在提示模式下看过短版本。截断但没有正文样本不构成反例。
function learn(app, history, { clip }) {
  const { cid, group, duration, rows } = clip;
  const matcher = new app.BiliOpedFingerprint.Matcher({ cid, group, duration, history, cautious: !!values.cautious });
  const learned = [];
  for (const row of rows) {
    const hit = matcher.push(row);
    if (hit && !hit.predicted) {
      const { type, from, to, signal, peer } = hit;
      learned.push({ type, from, to, signal, peer });
    }
  }
  history.push({ ...clip, learned });
}

function playback(app, history, { clip, frames }) {
  const { cid, group, duration, key, rows } = clip;
  // 成对目标是两个互斥的当前集，不能经由共享对象互相传递信息。
  const matcher = new app.BiliOpedFingerprint.Matcher({
    cid, group, duration, history: structuredClone(history), cautious: !!values.cautious,
  });
  const previewed = !!frames.length && typeof matcher.setPreview === 'function';
  if (previewed) matcher.setPreview(structuredClone(frames));
  const settings = { ...app.BiliOpedParse.SETTINGS_DEFAULTS, ugcFingerprint: mode, ugcChapters: 'off' };
  const video = { duration, currentTime: 0, readyState: 4, currentSrc: key };
  let jump, ranges = [];
  const engine = new app.BiliOpedEngine({
    current: () => true, notify() {}, now: () => video.currentTime * 1000,
    send(action, target) {
      assert.equal(action, 'seek');
      jump = { at: video.currentTime, target };
      video.currentTime = target;
      return 'player';
    },
  });
  // 构造器只收到当前媒体的身份和时长，后续每格只向匹配器提供当下样本。
  for (const row of rows) {
    video.currentTime = row[0] / 2 + 0.25;
    const match = matcher.push(row);
    if (match) {
      ranges = app.BiliOpedRules.selectSegments({
        media: { kind: 'video', key }, info: { ok: true }, settings, duration, fingerprints: [match],
      });
    }
    engine.step(video, ranges, settings, false);
    if (jump) break;
  }
  return { jump, previewed };
}

const tests = [
  ...[4, 6, 8].flatMap(prefix => [
    { label: '无反例', prefix },
    { label: '见过完整短版', prefix, witness: 'full' },
    { label: '见过短版及 4 秒正文', prefix, witness: 'partial' },
    { label: '历史在分岔前中断', prefix, witness: 'cut' },
    { label: '噪声丢格，无反例', prefix, noise: true },
    { label: '噪声丢格，有反例', prefix, noise: true, witness: 'full' },
  ]),
  { label: '仅画面同，声音变', mismatch: 'audio' },
  { label: '仅声音同，画面变', mismatch: 'visual' },
  { label: '异组同片头', foreign: true },
];

function evaluate(app, test, trial, channel) {
  const { prefix, witness, noise, mismatch, foreign } = test;
  const key = bits(seed + trial + 1000 * (prefix || 0));
  const history = [];
  learn(app, history, episode(key, 0, channel, length));
  learn(app, history, episode(key, 1, channel, length));
  if (witness) {
    const stop = witness === 'partial' ? prefix + 4 : witness === 'cut' ? prefix : Infinity;
    learn(app, history, episode(key, 2, channel, prefix, { stop, noise }));
  }
  const part = witness ? 3 : 2;
  const positive = episode(key, part, channel, length, { noise });
  const negative = episode(key, part, channel, prefix || length, { noise, mismatch });
  if (foreign) negative.clip.group = 'collection:99';
  const { jump, previewed } = playback(app, history, negative);
  if (!prefix) return { channel, wrong: !!jump, previewed };
  const { jump: good } = playback(app, history, positive);
  const { from } = positive;
  const fork = from + prefix;
  const shared = row => row[0] < fork * 2;
  assert.deepEqual(positive.clip.rows.filter(shared), negative.clip.rows.filter(shared));
  // 只有取得不同预览图的播放才能提前区分正负例。音频单通道和旧算法仍须保持因果一致。
  const differentPreview = previewed && negative.frames.some(([, hash], i) => hash !== positive.frames[i][1]);
  if (!differentPreview && (jump?.at < fork || good?.at < fork)) {
    assert.deepEqual(jump, good, '分岔前两集的输入相同，不能提前得出不同的决策');
  }
  const hit = !!good && good.at >= from && good.at < from + length && Math.abs(good.target - from - length) <= 1;
  const wrong = !!jump && (jump.at < from || jump.target > fork);
  return { channel, hit, wrong, previewed, delay: hit ? good.at - from : null, miss: !good, badTarget: !!good && !hit,
    witnessed: witness === 'full' || witness === 'partial' };
}

function summary(rows) {
  const count = name => rows.filter(row => row[name]).length;
  const waits = rows.filter(row => row.hit).map(row => row.delay).sort((a, b) => a - b);
  const mid = Math.floor(waits.length / 2);
  const median = waits.length ? (waits[mid] + waits[waits.length - 1 - mid]) / 2 : null;
  return { positives: rows.filter(row => row.hit != null).length, hits: count('hit'), misses: count('miss'),
    badTarget: count('badTarget'), negatives: rows.length, wrong: count('wrong'), median,
    p90: waits[Math.ceil(waits.length * 0.9) - 1] ?? null, previewed: count('previewed') };
}

function bench(previous) {
  const app = load(previous);
  const groups = tests.map(test => {
    const results = (test.mismatch ? ['both'] : channels).flatMap(channel =>
      Array.from({ length: trials }, (_, i) => evaluate(app, test, i, channel)));
    return { name: (test.prefix ? test.prefix + 's · ' : '') + test.label, results };
  });
  const pairs = groups.flatMap(group => group.results).filter(row => row.hit != null);
  return {
    version: previous ? base.slice(0, 7) : '当前',
    pairs: summary(pairs),
    witnessed: summary(pairs.filter(row => row.witnessed)),
    unwitnessed: summary(pairs.filter(row => !row.witnessed)),
    channels: Object.fromEntries(channels.map(ch => [ch, summary(pairs.filter(row => row.channel === ch))])),
    groups: groups.map(({ name, results }) => ({ name, ...summary(results) })),
  };
}

const results = (values.current ? [false] : [true, false]).map(bench);
if (values.json) {
  console.log(JSON.stringify({ synthetic: true, seed, trials, mode, length, preview: !!values.preview, results }, null, 2));
} else {
  console.log('合成片头逐格回放，不能估算实站识别率。种子 %d，每通道 %d 次，模式 %s。', seed, trials, mode);
  if (values.preview) console.log('仅对支持预览的版本和含画面的目标集额外提供每 4 秒一张的模拟预览。');
  console.log('完整片头 22 秒，终点容差 1 秒。短前缀对照在分岔前与正例完全相同。');
  console.log('误跳按跳入正文计。等待只统计命中，从真实片头起点计，单位秒。末三组为单独对照，仅测误跳。');
  for (const run of results) {
    console.log(run.version, '· 提供预览 ' + run.pairs.previewed + '/' + run.pairs.positives + ' 对');
    console.table([{ name: '成对总计', ...run.pairs }, { name: '有反例合计', ...run.witnessed },
      { name: '无反例合计（含中断）', ...run.unwitnessed }, ...run.groups].map(x => ({
      场景: x.name, 命中: x.positives ? x.hits + '/' + x.positives : '—',
      漏跳: x.misses, 错位: x.badTarget, 误跳: x.wrong + '/' + x.negatives, 中位等待: x.median, P90: x.p90,
    })));
  }
}

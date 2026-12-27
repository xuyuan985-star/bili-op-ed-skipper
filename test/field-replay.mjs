// 从仓库根目录运行 node test/field-replay.mjs _pkg/field [_pkg/bili-op-ed-skipper-1.5.1/lib/fingerprint.js]
// 只用画面指纹。标注用于事后评分，或在 --splice 中构造反例，均不传给匹配器。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { fingerprintRequest } from '../lib/fingerprint-store.js';
import '../lib/parse.js';
import '../lib/rules.js';
import '../content/engine.js';

const args = process.argv.slice(2);
const [directory = '_pkg/field', previous] = args.filter(arg => !arg.startsWith('--'));
// 预览只从独立来源传入。本集尚未播放的 rows 绝不能用于提前判断。
const previews = args.includes('--preview-stdin') ? JSON.parse(readFileSync(0, 'utf8')) : {};
const readonly = args.includes('--read-only');
const read = (name) => JSON.parse(readFileSync(join(directory, name + '.json'), 'utf8'));
// [cid, 片头起点、终点, 片尾距自然结束的时长]，单位为秒。null 为无独立片头或片尾。
const labels = {
  talk: [
    [30160259831, [29, 59.5], null], [30205085416, [30.5, 61.5], null],
    [30221533882, [30, 60.5], null], [30349724984, [29, 60], null],
  ],
  cs: [
    [35626789, [16.5, 25.5], 30.5], [39828298, [32.5, 42], 32],
    [37401231, [76, 85.5], 32], [153474218, [70, 79.5], 32],
    [35624740, [42, 51], 37], [35625389, [36, 45.5], 37],
    [153470410, [49.5, 58.5], 37], [36380407, [41, 50], 37], [36394036, [27.5, 36.5], 36.5],
    [36505062, [31, 40], 37], [36519060, [62.5, 72], 37], [36536835, [29.5, 39], 37],
  ],
  stn: [
    [959400171, [21.5, 43.5], 58.5], [967523378, [19.5, 40.5], 58.5],
    [994841130, [24.5, 46.5], 58.5], [1005161063, [26.5, 48.5], 58.5],
    [1015854923, [28, 50], 58.5], [1029306360, [28.5, 50.5], 58.5],
    [1040427523, [21, 43], 59], [1060572231, [40.5, 62.5], 50.5], [1072029077, [24.5, 46.5], 50.5],
    [1081400037, [22, 44], 58.5], [1089228852, [27, 49], 50.5], [1098971558, [28.5, 50.5], 58.5],
  ],
  future: [
    [31906729042, [103, 113], 27], [31906791775, [61, 71], 26.5],
    [31906792865, [47, 57], 28.5], [31906793641, [15, 24], 29],
    [31906794978, [46, 56], 26], [31906857436, [53, 63], 27.5],
  ],
  han: [830184031, 830184053, 830185714, 830192682, 830187770, 830188247, 830189679, 830192327, 830195749,
    830193455, 830194356, 830195786].map((cid) => [cid, null, null]),
};

// 使用扩展本身的合并、优先级和容量限制。仅把 chrome.storage.local 换成内存。
const db = {};
globalThis.chrome = { storage: { local: {
  async get(keys) {
    return Object.fromEntries((keys ?? Object.keys(db)).filter((k) => k in db).map((k) => [k, structuredClone(db[k])]));
  },
  async set(entries) { Object.assign(db, structuredClone(entries)); },
  async remove(keys) { for (const k of keys) delete db[k]; },
} } };
const store = async (msg) => {
  const response = await fingerprintRequest(msg, 1);
  assert.ok(response.ok, response.error);
  return response;
};

async function playback(Matcher, clip, mode, { save = true, frames = previews[clip.name] } = {}) {
  const { cid, key, duration, rows } = clip;
  const group = 'custom:' + clip.group;
  const request = { group, cid, duration, key };
  const { history, epoch } = await store({ action: 'load', ...request });
  const matcher = new Matcher({ ...request, history, cautious: mode === 'cautious' });
  if (mode === 'auto' && matcher.needsPreview?.()) matcher.setPreview(frames);
  const settings = { ...globalThis.BiliOpedParse.SETTINGS_DEFAULTS, ugcFingerprint: mode, ugcChapters: 'off' };
  const video = { duration, currentTime: 0, readyState: 4, currentSrc: key, ended: false };
  const watched = [], fingerprints = [], seeks = [];
  const engine = new globalThis.BiliOpedEngine({
    current: () => true, notify() {}, now: () => video.currentTime * 1000,
    send(action, target) {
      assert.equal(action, 'seek');
      seeks.push({ type: engine.active.seg.type, at: video.currentTime, target });
      video.currentTime = target;
      matcher.interrupt();
      return 'player';
    },
  });
  function step(result) {
    if (result) fingerprints.push(result);
    if (!fingerprints.length) return;
    const ranges = globalThis.BiliOpedRules.selectSegments({
      media: { key, kind: 'video' }, info: { ok: true }, duration, settings, fingerprints,
    });
    engine.step(video, ranges, settings, false);
  }
  for (const row of rows) {
    const t = Math.min(row[0] / 2 + 0.25, duration);
    if (t < video.currentTime) continue; // 已被跳过的画面不可用于后续集数
    video.currentTime = t;
    watched.push(row);
    step(matcher.push(row));
  }
  video.ended = true;
  step(matcher.ended());
  const learned = fingerprints.filter((f) => !f.predicted);
  if (save) await store({ action: 'save', ...request, epoch, rows: watched, learned });
  return { seeks, fingerprints };
}

function score({ seeks, fingerprints }, type, truth) {
  const jump = seeks.find((s) => s.type === type);
  const match = fingerprints.find((s) => s.type === type);
  const result = { truth, jump, match };
  if (!jump) return { ...result, outcome: truth ? 'miss' : 'reject' };
  if (!truth || jump.at < truth[0] || jump.at >= truth[1] || jump.target > truth[1] + 1) {
    return { ...result, outcome: 'wrong' };
  }
  return { ...result, delay: jump.at - truth[0], delta: jump.target - truth[1],
    outcome: jump.target < truth[1] - 1 ? 'partial' : 'hit' };
}

function counts(windows) {
  const hits = windows.filter((w) => w.outcome === 'hit');
  const delays = hits.map((w) => w.delay).sort((a, b) => a - b);
  const n = delays.length;
  const median = n ? (delays[Math.floor((n - 1) / 2)] + delays[Math.floor(n / 2)]) / 2 : null;
  return {
    positives: windows.filter((w) => w.truth).length, negatives: windows.filter((w) => !w.truth).length,
    hits: n, median, wrong: windows.filter((w) => w.outcome === 'wrong').length,
    partial: windows.filter((w) => w.outcome === 'partial').length,
    falseHints: windows.filter((w) => !w.truth && w.match && !w.match.predicted).length,
  };
}

// 从同一集的真实指纹中剪掉片头后半段，紧接本集正文。预览图同步剪切，不能偷看原片头。
// 每个变体都从原有历史独立播放，不写回，也不会改变下一集的训练样本。
async function testPrefixes(Matcher, clip, mode, [from, to]) {
  const probes = [];
  for (const length of [4, 6, 8]) {
    const cut = from + length;
    if (cut >= to) continue;
    const shift = to - cut;
    const shorten = (rows, factor) => rows.filter(([i]) => i < cut * factor || i >= to * factor)
      .map(([i, ...values]) => [i >= to * factor ? i - shift * factor : i, ...values]);
    const rows = shorten(clip.rows, 2).filter(([i]) => i / 2 <= to + 12);
    const frames = shorten(previews[clip.name] || [], 1);
    const { seeks } = await playback(Matcher, { ...clip, duration: clip.duration - shift, rows }, mode, { save: false, frames });
    const jump = seeks.find(s => s.type === 'op');
    probes.push({ name: clip.name, length, cut, jump, wrong: !!jump && (jump.at < from || jump.target > cut) });
  }
  return probes;
}

async function evaluate(file, mode) {
  await store({ action: 'clear' });
  const context = {};
  runInNewContext(readFileSync(file, 'utf8'), context, { filename: file });
  const results = [], probes = [];
  for (const [group, episodes] of Object.entries(labels)) {
    for (const [i, [cid, op, tail]] of episodes.entries()) {
      const name = group + '-' + (i + 1);
      const clip = read(name);
      assert.equal(clip.name, name);
      assert.equal(clip.group, group);
      assert.equal(String(clip.cid), String(cid));
      assert.equal(clip.chapters, 0);
      assert.ok(clip.rows.length && clip.rows.every((r, j) =>
        r[1] === null && r[2] != null && (!j || r[0] > clip.rows[j - 1][0])));
      if (args.includes('--splice') && op && i >= 2) {
        probes.push(...await testPrefixes(context.BiliOpedFingerprint.Matcher, clip, mode, op));
      }
      const playbackResult = await playback(context.BiliOpedFingerprint.Matcher, clip, mode);
      const ed = tail ? [clip.duration - tail, clip.duration] : null;
      results.push({ name, group, url: clip.url, cid, duration: clip.duration, warm: i >= 2, holdout: i >= 9,
        op: score(playbackResult, 'op', op), ed: score(playbackResult, 'ed', ed) });
    }
  }
  const summary = (items) => ({
    op: counts(items.map((x) => x.op)), ed: counts(items.map((x) => x.ed)),
    total: counts(items.flatMap((x) => [x.op, x.ed])),
  });
  const all = summary(results), warm = summary(results.filter((x) => x.warm));
  if (!readonly) console.log(file, mode, JSON.stringify(warm), 'all', JSON.stringify(all.total));
  for (const { name, op, ed } of results) for (const r of [op, ed]) {
    if (!readonly && (r.jump || r.match)) console.log(name, r.match.type, r.outcome, r.jump?.at, r.jump?.target,
      r.match.from, r.match.to, r.delay?.toFixed(2));
  }
  const calibration = summary(results.filter((x) => x.warm && !x.holdout));
  const holdout = summary(results.filter((x) => x.holdout));
  if (!readonly && probes.length) console.log('剪短片头后误跳', probes.filter(p => p.wrong).length, '/', probes.length);
  return { file, mode, all, warm, calibration, holdout, results, probes };
}

const reports = [];
if (previous) reports.push(await evaluate(previous, 'auto'));
for (const mode of args.includes('--fast-only') ? ['auto'] : ['auto', 'cautious']) reports.push(await evaluate('lib/fingerprint.js', mode));
const version = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).version;
if (readonly) console.log(JSON.stringify(reports));
else writeFileSync(join(directory, 'results-' + version.replaceAll('.', '') + '.json'), JSON.stringify(reports, null, 2) + '\n');

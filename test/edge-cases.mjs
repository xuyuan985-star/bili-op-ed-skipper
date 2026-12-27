// node test/edge-cases.mjs [_pkg/bili-op-ed-skipper-1.5.1/lib/fingerprint.js] [lib/fingerprint.js]
// 三集从空库按顺序播放。只用合成指纹，压力样本故意放大风险，不估算线上概率。
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import '../lib/parse.js';
import '../lib/rules.js';
import '../content/engine.js';

// 片尾 [重复段时长, 之后的剧情时长]，单位秒。前两集相同，第三集允许改变。
const cases = [
  { label: '固定片尾', ed: [24, 0] },
  { label: '新增 12 秒彩蛋', ed: [24, 0], next: [24, 12] },
  { label: '片尾缩短后接彩蛋', ed: [24, 0], next: [12, 12] },
  { label: '彩蛋变长，片尾不变', ed: [18, 6], next: [18, 18] },
  { label: '取消彩蛋，片尾变长', ed: [12, 12], next: [24, 0] },
  { label: '慢速换页字幕', ed: [24, 0], cadence: 6 },
  { label: '固定片头', op: 24 },
  { label: '固定主播布景，旁白不同', studio: true },
  { label: '共同标题卡后切正文', title: true },
  { label: '同配乐，第三集换成讲解', music: true },
  ...[2, 4, 6, 8].map((prefix) => ({ label: '仅共用前 ' + prefix + ' 秒', prefix })),
  ...[1, 2, 4, 6, 8].map((loop) => ({ label: loop + ' 秒循环背景', loop })),
];

function pattern(i) {
  let v = Math.imul(i + 333, 0x21f0aaad);
  v = Math.imul(v ^ v >>> 16, 0x735a2d97);
  return (v ^ v >>> 15) >>> 0;
}

function episode(test, n) {
  const duration = [600, 540, 660][n];
  const type = test.ed ? 'ed' : 'op';
  const [length, tail] = (n === 2 && test.next) || test.ed || [test.op || 24, 0];
  const from = test.ed ? duration - length - tail : [9, 17, 23][n];
  const rows = [];
  for (let bin = from * 2 - 12; bin < (test.ed ? duration : from + length + 6) * 2; bin++) {
    const i = bin - from * 2;
    const personal = pattern(10000 * (n + 1) + bin);
    let visual = personal;
    if (i >= 0 && i < length * 2 && !(n === 2 && test.prefix && i >= 2 * test.prefix)) {
      // 同一背景轻微动作、分集标题只改少数字形，模拟画面结构几乎不变的正文。
      if (test.studio) visual = (pattern(0) ^ (personal & 0x1f)) >>> 0;
      else if (test.title) visual = i < 12 ? (pattern(i) ^ (1 << n)) >>> 0 : personal;
      else if (test.loop) visual = pattern(i % (test.loop * 2));
      else visual = pattern(Math.floor(i / (test.cadence || 1)));
    }
    const music = test.music && i >= 0 && i < 2 * length;
    const audio = music ? pattern(500 + i) : test.studio || test.music ? pattern(personal) : null;
    rows.push([bin, audio, test.music && n === 2 ? personal : visual]);
  }
  const truth = (test.ed || test.op) ? { type, from, to: from + length } : null;
  return { clip: { duration, rows, group: 'collection:42', cid: String(n + 1), key: 'v:bvtest:p' + (n + 1) }, truth };
}

function simulate(Matcher, test, mode) {
  const history = [];
  const settings = { ...globalThis.BiliOpedParse.SETTINGS_DEFAULTS, ugcChapters: 'off', ugcFingerprint: mode };
  for (let n = 0; n < 3; n++) {
    const { clip, truth } = episode(test, n);
    const matcher = new Matcher({ ...clip, history, cautious: mode === 'cautious' });
    const video = { duration: clip.duration, currentTime: 0, readyState: 4, currentSrc: clip.key };
    let match, jump;
    const engine = new globalThis.BiliOpedEngine({
      current: () => true, notify() {},
      send(action, target) {
        jump = { type: engine.active.seg.type, at: video.currentTime, target };
        video.currentTime = target;
        return 'player';
      },
    });
    for (const row of clip.rows) {
      video.currentTime = row[0] / 2 + 0.25;
      match ||= matcher.push(row);
      if (!match) continue;
      const ranges = globalThis.BiliOpedRules.selectSegments({
        media: { kind: 'video', key: clip.key }, settings, duration: clip.duration, fingerprints: [match],
      });
      engine.step(video, ranges, settings, false);
      if (jump) break;
    }
    match ||= matcher.ended();
    if (jump) {
      if (n < 2) throw new Error('学习期提前自动跳转');
      if (!truth) return '误跳 ' + (jump.target - jump.at).toFixed(2) + ' 秒';
      if (jump.type !== truth.type || jump.at < truth.from || jump.at >= truth.to) return '区间外误跳';
      const error = jump.target - truth.to;
      if (error > 1) return '多跳 ' + error.toFixed(2) + ' 秒';
      if (error < -1) return '少跳 ' + (-error).toFixed(2) + ' 秒';
      return '命中 ' + (jump.at - truth.from).toFixed(2) + ' 秒';
    }
    if (n === 2) return truth ? '漏检' : '保留';
    clip.learned = match && !match.predicted ? [match] : [];
    history.push(clip);
  }
}

const files = process.argv.slice(2);
if (!files.length) files.push(fileURLToPath(new URL('../lib/fingerprint.js', import.meta.url)));
for (const file of files) {
  const context = {};
  runInNewContext(readFileSync(file, 'utf8'), context, { filename: file });
  const { Matcher } = context.BiliOpedFingerprint;
  console.log(file, '· 命中列为等待时长，误跳列为跳过正文时长，落点容差 1 秒。');
  console.table(cases.map((test) => ({
    样本: test.label, 快速: simulate(Matcher, test, 'auto'), 延长确认: simulate(Matcher, test, 'cautious'),
  })));
}

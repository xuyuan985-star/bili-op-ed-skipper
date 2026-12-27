import test from 'node:test';
import assert from 'node:assert/strict';
import '../lib/parse.js';
import '../lib/rules.js';

const { SETTINGS_DEFAULTS: defaults, parseMedia, normalizeRange } = globalThis.BiliOpedParse;
const { routeKey, resolveMedia, matchesRoute, detectChapters, selectSegments } = globalThis.BiliOpedRules;
const parse = (path) => parseMedia('https://www.bilibili.com/' + path);
const video = parse('video/BV1Qx411V7qS');
const ep = parse('bangumi/play/ep101');
const chapter = (content, from = 0, to = 90) => ({ content, from, to });
const rules = (overrides, settings = {}) => selectSegments({
  media: video, duration: 1000, ...overrides, settings: { ...defaults, ...settings },
});

test('严格解析链接，错误分 P 和损坏的集号不回落到首集', () => {
  for (const p of ['0', '-1', '', '2x', 'NaN', '1.5', '9999999999999999999999']) {
    assert.equal(parse('video/BV123?p=' + p), null);
    assert.equal(parse('bangumi/play/ss9?p=' + p), null);
  }
  assert.equal(parse('bangumi/play/ep42extra'), null);
  assert.equal(parse('video/av22data'), null);
  assert.equal(parse('bangumi/play/ss7/?p=2').page, 2);
});

test('清除无效范围，0 秒是合法起点', () => {
  for (const from of [null, false, '', '  ', -1, NaN, Infinity, []]) {
    assert.equal(normalizeRange({ from, to: 30 }, 'op'), null);
  }
  assert.equal(normalizeRange({ from: 0, to: 30 }, 'op').from, 0);
});

test('导航按分集，单集标记使用确认的 ep，旧 ss 不能成为单集键', () => {
  const a = parse('bangumi/play/ss7');
  const b = parse('bangumi/play/ss7?p=2');
  const info = { ok: true, epId: 101, seasonId: 7 };
  assert.notEqual(routeKey(a), routeKey(b));
  assert.equal(resolveMedia(a, {}).key, '');
  assert.equal(resolveMedia(a, info).key, ep.key);
  assert.equal(matchesRoute(a, info), true);
  assert.equal(matchesRoute(a, { ...info, seasonId: 8 }), false);
  assert.equal(matchesRoute(ep, { ...info, epId: 102 }), false);
  assert.equal(routeKey(ep), routeKey(parse('bangumi/play/ep101?foo=ignored')));
});

test('按段选择手动、官方和整季，优先级独立，番剧不启用固定秒数', () => {
  const data = {
    media: ep, local: { op: { from: 5, to: 25 } },
    series: { ed: { from: 900, to: 950 } },
    info: { ok: true, segments: [{ type: 'op', from: 60, to: 150 }] },
  };
  assert.deepEqual(rules(data).map((s) => s.src), ['manual', 'series']);
  assert.deepEqual(rules(data, { preferManual: false }).map((s) => s.src), ['official', 'series']);
  for (const info of [{}, { ok: false }, { ok: true, segments: [] }]) {
    assert.deepEqual(rules({ media: ep, info }, { fixedOpSec: 30, fixedEdSec: 30 }), []);
  }
});

test('普通投稿固定秒数等待识别，不允许整段跳过短视频或 OP/ED 交叉', () => {
  const settings = { fixedOpSec: 90, fixedEdSec: 40 };
  for (const context of [{ loading: true }, { duration: 30 }, { duration: 120 }, { duration: 130 }, { duration: 134 }]) {
    assert.deepEqual(rules(context, settings), []);
  }
  assert.deepEqual(rules({}, settings).map((s) => [s.from, s.to]), [[0, 90], [960, 1000]]);
});

test('仅匹配明确的完整标题，保留片头前的剧情和片尾后的彩蛋', () => {
  const rows = [chapter('冷开场', 0, 52), chapter('片头（ＯＰ）', 52, 112),
    chapter('正片', 112, 905), chapter('ED', 905, 970), chapter('彩蛋', 970, 1000)];
  assert.deepEqual(detectChapters(rows, 1000), [
    { type: 'op', from: 52, to: 112, src: 'chapter' }, { type: 'ed', from: 905, to: 970, src: 'chapter' },
  ]);
  for (const label of ['OP解析', '片头曲合集', 'OP1', '开场', '序言', 'opening scene', '三连', '预告', '结尾', '片尾彩蛋', 'ED 教程']) {
    assert.deepEqual(detectChapters([chapter(label), chapter(label, 900, 990)], 1000), []);
  }
});

test('重复、交叉、越界、过短、过长、位置异常的章节都不采用', () => {
  for (const rows of [
    [chapter('op'), chapter('片头', 91, 120)], [chapter('op'), chapter('正片', 40, 800)],
    [chapter('op', 400, 450)], [chapter('ED', 0, 40)], [chapter('ED', 900, 1100)],
    [chapter('opening', 0, 190)], [chapter('OP', 0, 3)], [chapter('OP', -5, 30)],
    [chapter('OP', 1, NaN)], [chapter('op'), ...Array(500).fill(chapter('xx', 100, 300))],
  ]) assert.deepEqual(detectChapters(rows, 1000), []);
  assert.deepEqual(detectChapters([chapter('OP')], 200), []);
});

test('默认只建议，开启后按精确章节跳。手动标记永远优先于投稿章节', () => {
  const data = { info: { chapters: [chapter('Opening', 10, 50)] } };
  assert.equal(rules(data)[0].src, 'suggestion');
  assert.deepEqual(rules(data, { ugcChapters: 'off' }), []);
  assert.equal(rules(data, { fixedOpSec: 30 })[0].src, 'fixed');
  assert.equal(rules(data, { ugcChapters: 'auto', fixedOpSec: 30 })[0].src, 'chapter');
  const local = { op: { from: 8, to: 34 } };
  assert.equal(rules({ ...data, local }, { preferManual: false, ugcChapters: 'auto' })[0].src, 'manual');
});

test('不让低优先级规则覆盖人工输入或在人工区间结束后连跳', () => {
  const data = { local: { ed: { from: 10, to: 20 } } };
  assert.deepEqual(rules(data, { fixedOpSec: 40 }).map((s) => s.src), ['manual']);
  assert.deepEqual(rules({ local: { op: { from: 100, to: 1100 } } }), []);
});

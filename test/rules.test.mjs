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

test('列表链接按入口选取当前投稿，oid 只接受明确的视频类型', () => {
  const bv = parse('video/BV1ABc?p=3');
  const av = parse('video/av123');
  assert.deepEqual(parse('s/video/BV1ABc?p=3'), bv);
  assert.deepEqual(parse('video/?bvid=BV1ABc&p=3'), bv);
  assert.deepEqual(parse('video/?aid=123'), av);
  assert.deepEqual(parse('medialist/play/ml8/av123/BV1ABc/?aid=999&p=3'), bv);
  assert.deepEqual(parse('medialist/play/ml8/av123?bvid=BVother'), av);
  assert.deepEqual(parse('medialist/play/ml8?oid=123&otype=2'), av);
  assert.deepEqual(parse('list/watchlater/av123?bvid=BV1ABc&oid=456&otype=2&p=3'), bv);
  assert.deepEqual(parse('list/9/BVother?aid=123&oid=456&otype=2'), av);
  assert.deepEqual(parse('list/9?oid=123&otype=2'), av);
  assert.deepEqual(parse('list/9/av123'), av);
  assert.deepEqual(parse('list/9/BV1ABc?p=3'), bv);
  for (const path of [
    'list/9?oid=123', 'list/9?oid=123&otype=1', 'list/9?oid=0&otype=2',
    'list/9?oid=123&otype=2&otype=1', 'list/9?oid=123&oid=456&otype=2', 'list/9?aid=1&aid=2',
    'list/9?bvid=BVone&bvid=BVtwo', 'list/9?aid=123&p=1&p=2', 'medialist/play/ml8/xaV123',
    'medialist/play/ml8/av123xx', 'medialist/play/ml8/av0', 's/video/av0', 'other?oid=1&otype=2',
  ]) assert.equal(parse(path), null, path);
  assert.equal(parseMedia('https://www.bilibili.com.example.org/list/?oid=123&otype=2'), null);
});

test('ss 显式剧集优先，换集切换导航键，标记只绑定已核实的 ep', () => {
  const a = parse('bangumi/play/ss7?ep_id=101&next_ep_id=108&p=4');
  const alias = parse('bangumi/play/ss7?epId=101&ep_id=101&nextEpId=109&p=2');
  const b = parse('bangumi/play/ss7?epId=102&p=4');
  const info = { ok: true, epId: 101, seasonId: 7 };
  assert.equal(a.epId, '101');
  assert.equal(a.nextEpId, '108');
  assert.equal(alias.nextEpId, '109');
  assert.equal(routeKey(a), routeKey(alias));
  assert.notEqual(routeKey(a), routeKey(b));
  assert.notEqual(routeKey(a), routeKey(parse('bangumi/play/ss7?p=101')));
  assert.notEqual(routeKey(a), routeKey(parse('bangumi/play/ss8?epId=101')));
  assert.equal(matchesRoute(a, info), true);
  assert.equal(resolveMedia(a, info).key, ep.key);
  assert.equal(matchesRoute(b, info), false);
  assert.equal(resolveMedia(b, info).key, '');
  assert.equal(resolveMedia(a, { ...info, seasonId: 8 }).key, '');
  assert.equal(resolveMedia(a, { ...info, ok: false }).key, '');
  assert.equal(resolveMedia(a, {}).key, '');
  assert.equal(parse('bangumi/play/ep101?ep_id=102&nextEpId=104').nextEpId, '104');
  assert.equal(routeKey(parse('bangumi/play/ep101?ep_id=102')), routeKey(ep));
});

test('损坏或冲突的 ep_id 不回退；错误的下一集提示只需忽略预取', () => {
  for (const query of ['ep_id=', 'epId=0', 'ep_id=-1', 'epId=102x', 'ep_id=101&epId=102', 'ep_id=1&ep_id=2']) {
    assert.equal(parse('bangumi/play/ss7?p=1&' + query), null);
  }
  for (const query of ['next_ep_id=0', 'nextEpId=x', 'nextEpId=103&next_ep_id=102']) {
    const route = parse('bangumi/play/ss7?epId=101&' + query);
    assert.equal(route.epId, '101');
    assert.equal(route.nextEpId, null);
  }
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

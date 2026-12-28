// 离线回归：所有接口均使用本地合成数据，额外网络请求会使测试失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearSkipCache, fetchSkip, fetchVideoGroup, findClipList, segmentsFromClipList, segmentsFromSkip } from '../lib/bili-api.js';

const ep = { kind: 'bangumi', type: 'ep', id: '12' };
const ss = { kind: 'bangumi', type: 'ss', id: '7', page: 2 };
const video = { kind: 'video', id: 'BVabcd' };
const op = { start: 0, end: 45 };
const ed = { start: 860, end: 900 };
const episode = (id, skip = { op, ed }) => ({ id, cid: 100 + id, duration: 900000, skip });
const season = (...episodes) => ({ code: 0, result: { season_id: 7, episodes } });
const clip = (type, start, end) => ({ clipType: 'CLIP_TYPE_' + type, start, end });
const clips = (...list) => ({ code: 0, result: { video_info: { clip_info_list: list } } });
const pages = { code: 0, data: [{ cid: 20, page: 1, duration: 15500 }, { cid: 22, page: 2, duration: 601 }] };
const chapter = { content: '片头', from: 0, to: 50 };
const points = (extra = {}) => ({ code: 0, data: { cid: 20, bvid: video.id, view_points: [chapter], ...extra } });
const view = (extra = {}) => ({
  code: 0, data: { aid: 18, bvid: video.id, cid: 20, pages: pages.data, owner: { mid: 99 }, ...extra },
});

function mockFetch(t, ...responses) {
  clearSkipCache();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    const response = responses[calls.length];
    calls.push({ pathname, params: Object.fromEntries(searchParams), ...options });
    if (response === undefined) throw new Error('未预期的请求 ' + url);
    if (response instanceof Error) throw response;
    if (typeof response === 'function') return response(options);
    return { ok: true, text: async () => JSON.stringify(await response) };
  });
  t.after(() => {
    clearSkipCache();
    assert.equal(calls.length, responses.length, '接口调用次数');
  });
  return calls;
}

test('拒绝空值、负数、过短区间和相似标签，保留 0 秒起点', () => {
  for (const value of [null, false, [], ' ', -1, Infinity, NaN]) {
    assert.deepEqual(segmentsFromSkip({ op: { start: value, end: 99 } }), []);
  }
  assert.deepEqual(segmentsFromSkip({ op: { start: '0', end: '45' }, ed: { start: 20, end: 21 } }),
    [{ type: 'op', from: 0, to: 45 }]);
  const nested = { clip_info_list: [], data: { clip_info_list: [
    clip('OP_EXTRA', 0, 10), clip('EDIT', 5, 9), clip('OP', -2, 20), clip('ED', '850', 880),
  ] } };
  nested.cycle = nested;
  assert.deepEqual(segmentsFromClipList(findClipList(nested)), [{ type: 'ed', from: 850, to: 880, toast: '' }]);
});

test('ep 缺失不使用首集，ss 越界不跳花絮，返回其他季时拒绝匹配', async (t) => {
  const one = season(episode(11));
  one.result.sections = [{ episodes: [episode(13)] }];
  mockFetch(t, one, one, season(episode(11), episode(12)));
  assert.match((await fetchSkip(ep)).error, /ep12/);
  assert.match((await fetchSkip(ss)).error, /第 2 集/);
  assert.match((await fetchSkip({ ...ss, id: '9' })).error, /季编号/);
  assert.equal((await fetchSkip({ ...ss, page: 0 })).ok, false);
});

test('ep 可精确命中特别篇，ss 按正片索引分开缓存，有双段时不请求备用接口', async (t) => {
  const list = season(episode(11), episode(13));
  list.result.sections = [{ episodes: [episode(12)] }];
  const calls = mockFetch(t, list, list, list);
  const result = await fetchSkip(ep, { chapters: true });
  assert.equal(result.epId, 12);
  assert.equal(result.cid, 112);
  assert.equal(result.seriesKey, 'ss:7');
  assert.equal(result.duration, 900);
  assert.equal(result.source, 'official');
  assert.equal(result.segments.length, 2);
  assert.equal((await fetchSkip({ ...ep, page: 2 })).cached, true);
  assert.equal((await fetchSkip(ss)).epId, 13);
  assert.equal((await fetchSkip({ ...ss, page: 1 })).epId, 11);
  assert.deepEqual(calls.map((c) => c.params), [{ ep_id: '12' }, { season_id: '7' }, { season_id: '7' }]);
});

test('ss 显式集号严格核季，缓存与序号及其他剧集隔离，特别篇不推测下一集', async (t) => {
  const list = season(episode(11), episode(18));
  list.result.section = [{ episodes: [{ ...episode(12), id: undefined, ep_id: 12 }] }];
  const calls = mockFetch(t, list, list, list, list, list);
  const selected = await fetchSkip({ ...ss, epId: '11' });
  assert.equal(selected.epId, 11);
  assert.deepEqual(selected.nextMedia, { kind: 'bangumi', type: 'ep', id: '18', page: 1 });
  assert.equal((await fetchSkip({ ...ss, epId: 11, page: 99 })).cached, true);
  assert.equal((await fetchSkip(ss)).epId, 18);
  const special = await fetchSkip({ ...ss, epId: '12', nextEpId: '18' });
  assert.equal(special.epId, 12);
  assert.equal(special.nextMedia, undefined);
  assert.match((await fetchSkip({ ...ss, epId: '13' })).error, /ep13/);
  assert.match((await fetchSkip({ ...ss, id: '9', epId: '11' })).error, /季编号/);
  assert.deepEqual(calls.map((call) => call.params.season_id), ['7', '7', '7', '7', '9']);
});

test('损坏的精确集号不联网，缺少季号、集号歧义或 cid 冲突时不采用分段', async (t) => {
  mockFetch(t, { code: 0, result: { episodes: [episode(12)] } },
    season({ ...episode(12), season_id: 9 }), season({ ...episode(12), ep_id: 11 }),
    season(episode(12), { ...episode(12), cid: 899 }));
  for (const epId of ['', null, false, [12], {}, '12x', '0', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await fetchSkip({ ...ss, epId })).ok, false);
  }
  for (let i = 0; i < 4; i++) {
    const result = await fetchSkip({ ...ss, epId: '12' });
    assert.equal(result.ok, false);
    assert.equal(result.segments, undefined);
  }
});

test('下一集以正片顺序为准，每次命中缓存和并发合并均独立检查 URL 提示', async (t) => {
  const list = season(episode(12), episode(18));
  mockFetch(t, list, list);
  const [mismatch, match] = await Promise.all([
    fetchSkip({ ...ep, nextEpId: '13' }), fetchSkip({ ...ep, nextEpId: '18' }),
  ]);
  assert.equal(mismatch.ok, true);
  assert.equal(mismatch.nextMedia, undefined);
  assert.deepEqual(match.nextMedia, { kind: 'bangumi', type: 'ep', id: '18', page: 1 });
  for (const nextEpId of ['12', '13', null, 'x', [18], '']) {
    const cached = await fetchSkip({ ...ep, nextEpId });
    assert.equal(cached.cached, true);
    assert.equal(cached.nextMedia, undefined);
  }
  assert.deepEqual((await fetchSkip(ep)).nextMedia, match.nextMedia);
  const last = await fetchSkip({ ...match.nextMedia, nextEpId: '19' });
  assert.equal(last.epId, 18);
  assert.equal(last.nextMedia, undefined);
});

test('同一季下一项编号、cid 或归属不明确时不提供预取目标', async (t) => {
  const invalid = [
    [{ ...episode(18), cid: 112 }], [{ ...episode(18), cid: 0 }], [{ ...episode(18), season_id: 9 }],
    [{ ...episode(18), ep_id: 19 }], [episode(18), episode(18)], [episode(18), episode(12)], [null, episode(18)],
  ];
  mockFetch(t, ...invalid.map((rows) => season(episode(12), ...rows)));
  for (const rows of invalid) {
    const current = await fetchSkip(ep, { force: true });
    assert.equal(current.epId, 12);
    assert.equal(current.nextMedia, undefined, JSON.stringify(rows));
  }
});

test('主接口已有片头，第一备用接口重复片头，第二备用接口补片尾', async (t) => {
  const calls = mockFetch(t, season(episode(12, { op })), clips(clip('OP', 1, 90)), clips(clip('ED', 860, 900)));
  const data = await fetchSkip(ep);
  assert.deepEqual(data.segments, [
    { type: 'op', from: 0, to: 45 }, { type: 'ed', from: 860, to: 900, toast: '' },
  ]);
  assert.deepEqual(calls.slice(1).map((c) => c.pathname), ['/pgc/player/web/playurl', '/pgc/player/web/v2/playurl']);
  assert.equal(calls[2].params.ep_id, '12');
  assert.equal(calls[2].params.cid, '112');
});

test('只缺片头时补足即停，第一备用接口也能和第二备用接口互补', async (t) => {
  mockFetch(t, season(episode(12, { ed })), clips(clip('OP', 5, 45), clip('ED', 750, 810)),
    season(episode(12, {})), clips(clip('ED', 860, 900)), clips(clip('OP', 5, 45)));
  const first = await fetchSkip(ep);
  assert.deepEqual(first.segments.map((s) => s.from), [5, 860]);
  const second = await fetchSkip(ep, { force: true });
  assert.equal(second.source, 'official-clip');
  assert.deepEqual(second.segments.map((s) => s.from), [5, 860]);
});

test('冲突的备用片尾不能挤掉主片头，同源冲突则用下一接口重新判断', async (t) => {
  mockFetch(t, season(episode(12, { op })), clips(clip('ED', 44, 90)), clips(clip('ED', 860, 9999)),
    season(episode(12, { op, ed: { start: 10, end: 80 } })), clips(clip('OP', 5, 60), clip('ED', 860, 900)));
  const primary = await fetchSkip(ep);
  assert.deepEqual(primary.segments, [{ type: 'op', from: 0, to: 45 }]);
  const fallback = await fetchSkip(ep, { force: true });
  assert.deepEqual(fallback.segments.map((s) => s.from), [5, 860]);
});

test('备用接口报错或剧集不匹配，保留主数据并允许重试', async (t) => {
  const mismatch = clips(clip('ED', 850, 900));
  mismatch.result.cid = 113;
  mockFetch(t, season(episode(12, { op })), mismatch, { code: -1, message: '失败' },
    season(episode(12, {})), new Error('离线'), clips(clip('ED', 860, 900), clip('OP', 40, 70)));
  const partial = await fetchSkip(ep);
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.match(partial.error, /备用/);
  assert.deepEqual(partial.segments, [{ type: 'op', from: 0, to: 45 }]);
  const retry = await fetchSkip(ep);
  assert.equal(retry.segments.length, 2);
  assert.equal(retry.error, undefined);
  assert.equal((await fetchSkip(ep)).cached, true);
});

test('失败不等于无数据，只有正常无分段才缓存，强制刷新绕过已缓存结果', async (t) => {
  const empty = season(episode(12, {}));
  mockFetch(t, () => ({ ok: false, status: 503 }), () => ({ ok: true, text: async () => '<html>' }),
    empty, new Error('离线'), clips(), empty, clips(), clips(), season(episode(12)));
  assert.match((await fetchSkip(ep)).error, /503/);
  assert.match((await fetchSkip(ep)).error, /JSON/);
  assert.equal((await fetchSkip(ep)).partial, true);
  const valid = await fetchSkip(ep);
  assert.deepEqual(valid.segments, []);
  assert.equal(valid.error, undefined);
  assert.match(valid.hint, /没有/);
  assert.equal((await fetchSkip(ep)).cached, true);
  assert.equal((await fetchSkip(ep, { force: true })).segments.length, 2);
});

test('登录和验证页只返回处理提示，异常原文不外传、不自动重试或缓存', async (t) => {
  const html = (title) => () => ({ ok: true, text: async () => '<html>' + title + ' PRIVATE_DATA</html>' });
  mockFetch(t, html('请登录'), html('安全验证'), html('临时页面'),
    () => ({ ok: false, status: 412 }), { code: -101, message: 'PRIVATE_DATA' },
    { code: -352, message: 'PRIVATE_DATA' }, season(episode(12)));
  for (const hint of [/登录/, /安全验证/, /网页/, /安全验证/, /登录/, /安全验证/]) {
    const result = await fetchSkip(ep);
    assert.equal(result.ok, false);
    assert.match(result.error, hint);
    assert.doesNotMatch(result.error, /PRIVATE_DATA|<html>/);
  }
  assert.equal((await fetchSkip(ep)).ok, true);
});

test('剧集查询共享 8 秒预算，备用请求只用剩余时间，超时保留已有片头并可重试', async (t) => {
  let now = 0;
  const waits = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (abort, ms) => waits.push({ abort, ms }));
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const delayed = (ms, json) => () => ({ ok: true, text: async () => {
    now += ms;
    return JSON.stringify(json);
  } });
  const hung = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    const { ms, abort } = waits.at(-1);
    now += ms;
    queueMicrotask(abort);
  });
  mockFetch(t, delayed(4900, season(episode(12, { op }))), delayed(2400, clips()), hung,
    delayed(4800, season(episode(12, { op }))), delayed(3300, clips()), season(episode(12)));
  const result = await fetchSkip(ep);
  assert.deepEqual(waits.map((w) => w.ms), [5000, 2500, 700]);
  assert.equal(now, 8000);
  assert.equal(result.partial, true);
  assert.match(result.error, /超时/);
  assert.deepEqual(result.segments, [{ type: 'op', from: 0, to: 45 }]);
  assert.equal((await fetchSkip(ep)).partial, true);
  assert.equal(waits.length, 5, '预算耗尽后不再请求第二个备用接口');
  assert.equal((await fetchSkip(ep)).segments.length, 2);
});

test('合并并发查询，慢请求不能写回刷新后的缓存', async (t) => {
  let finish;
  const old = new Promise((resolve) => { finish = resolve; });
  mockFetch(t, old, season(episode(12)));
  const first = fetchSkip(ep);
  const same = fetchSkip(ep);
  assert.equal((await fetchSkip(ep, { force: true })).segments[0].from, 0);
  finish(season(episode(12, { op: { start: 10, end: 40 }, ed })));
  assert.equal((await first).segments[0].from, 10);
  assert.deepEqual(await same, await first);
  const latest = await fetchSkip(ep);
  assert.equal(latest.cached, true);
  assert.equal(latest.segments[0].from, 0);
});

test('清缓存时使尚未返回的请求失去写入资格', async (t) => {
  mockFetch(t, pages, pages);
  const old = fetchSkip(video);
  clearSkipCache();
  await old;
  assert.equal((await fetchSkip(video)).cached, undefined);
});

test('普通投稿按 P 编号定位，越界不回落，三小时以上仍按秒计', async (t) => {
  const calls = mockFetch(t, { ...pages, data: [...pages.data].reverse() }, pages, pages, { code: 0, data: [{ cid: 0 }] });
  assert.equal((await fetchSkip(video)).duration, 15500);
  assert.equal((await fetchSkip({ ...video, page: 2 }, { chapters: 'true' })).cid, 22);
  assert.match((await fetchSkip({ ...video, page: 3 })).error, /第 3 P/);
  assert.equal((await fetchSkip({ ...video, page: 0 })).ok, false);
  assert.match((await fetchSkip(video, { force: true, chapters: true })).error, /cid/);
  assert.ok(calls.every((c) => c.pathname === '/x/player/pagelist'));
});

test('仅同一投稿完整分 P 共享标记，按实际 P 号给出下一 P，不额外查询章节或合集', async (t) => {
  const identified = { code: 0, data: pages.data.map((p) => ({ ...p, aid: 18, bvid: video.id })) };
  const calls = mockFetch(t, { ...pages, data: [...pages.data].reverse() }, pages, pages, identified);
  const first = await fetchSkip(video);
  assert.deepEqual(first.nextMedia, { ...video, page: 2 });
  assert.equal(first.seriesLabel, '本投稿');
  assert.equal(first.seriesKey, 'ugc:' + video.id);
  const second = await fetchSkip(first.nextMedia);
  assert.equal(second.seriesKey, first.seriesKey);
  assert.equal(second.cid, 22);
  assert.equal(second.nextMedia, undefined);
  const av = await fetchSkip({ kind: 'video', id: 'av18' });
  assert.equal(av.seriesKey, 'ugc:18');
  assert.equal((await fetchSkip(video, { force: true })).seriesKey, av.seriesKey);
  assert.ok(calls.every((call) => call.pathname === '/x/player/pagelist'));
});

test('首 P 从同一份分 P 列表选出片尾参考，至多三集，不依赖章节或历史记录', async (t) => {
  const data = Array.from({ length: 52 }, (_, i) => ({
    page: String(i + 1), cid: 42000000000 + i, duration: '1647', part: '不传出其他分 P 标题',
  })).reverse();
  const calls = mockFetch(t, { code: 0, data });
  const first = await fetchSkip(video);
  assert.deepEqual(first.endingPeers, [
    { page: 2, cid: '42000000001', duration: 1647 },
    { page: 3, cid: '42000000002', duration: 1647 },
    { page: 4, cid: '42000000003', duration: 1647 },
  ]);
  assert.deepEqual((await fetchSkip(video)).endingPeers, first.endingPeers);
  assert.deepEqual(calls.map(c => c.pathname), ['/x/player/pagelist']);
});

test('片尾参考按页距及实际时长差排序，跳过短片或时长无效的分 P', async (t) => {
  const data = [1644, 1767, 1647, 1648, 59, null, 'bad', 60].map((duration, i) =>
    ({ page: i + 1, cid: String(201 + i), duration }));
  mockFetch(t, { code: 0, data }, { code: 0, data }, { code: 0, data }, { code: 0, data: [
    { ...data[0] }, { ...data[1], duration: ' ' }, { ...data[2], duration: 59 },
  ] });
  const at = page => fetchSkip({ ...video, page });
  assert.deepEqual((await at(3)).endingPeers, [
    { page: 4, cid: '204', duration: 1648 },
    { page: 2, cid: '202', duration: 1767 },
    { page: 1, cid: '201', duration: 1644 },
  ]);
  assert.deepEqual((await at(8)).endingPeers.map(p => p.page), [4, 3, 2]);
  assert.equal((await at(5)).endingPeers, undefined);
  assert.equal((await at(1)).endingPeers, undefined);
});

test('投稿共享键统一 BV 前缀，保留编号本身的大小写', async (t) => {
  const calls = mockFetch(t, pages);
  const first = await fetchSkip({ ...video, id: 'bv1AbC' });
  assert.equal(first.seriesKey, 'ugc:BV1AbC');
  assert.equal(calls[0].params.bvid, 'BV1AbC');
  assert.equal((await fetchSkip({ ...video, id: 'BV1AbC' })).cached, true);
});

test('单 P、缺号、重复、错投稿或无法核对 cid 时不共享标记也不预取', async (t) => {
  const first = pages.data[0], second = pages.data[1];
  const cases = [
    [first], [first, { ...second, page: 3 }], [first, second, second], [first, { ...second, cid: 20 }],
    [first, { ...second, cid: 0 }], [first, { ...second, bvid: 'BVother' }],
    [{ ...first, aid: 11 }, { ...second, aid: 22 }], [{ cid: 20 }, { cid: 22 }],
  ];
  mockFetch(t, ...cases.map((data) => ({ code: 0, data })), { code: 0, data: [first, first] });
  for (const rows of cases) {
    const current = await fetchSkip(video, { force: true });
    assert.equal(current.cid, 20);
    assert.equal(current.seriesKey, '', JSON.stringify(rows));
    assert.equal(current.nextMedia, undefined);
    assert.equal(current.endingPeers, undefined);
  }
  assert.match((await fetchSkip(video, { force: true })).error, /重复/);
});

test('仅启用章节模式才匿名请求，限制返回字段，长标题保留范围防止漏判重叠', async (t) => {
  const opts = { chapters: true };
  const response = points({ user: 'irrelevant', view_points: [
    { ...chapter, from: '0', to: '50', extra: 'irrelevant' },
    { content: 'OP' + ' '.repeat(300) + '教程', from: 10, to: 40 },
  ] });
  const calls = mockFetch(t, pages, pages, response);
  assert.deepEqual((await fetchSkip(video)).chapters, []);
  const result = await fetchSkip(video, opts);
  assert.deepEqual(result.chapters, [chapter, { content: '', from: 10, to: 40 }]);
  assert.deepEqual(result.segments, []);
  assert.equal(result.bvid, video.id);
  assert.equal(result.cid, 20);
  assert.equal(result.user, undefined);
  assert.equal(calls[2].pathname, '/x/player/v2');
  assert.deepEqual(calls[2].params, { bvid: video.id, cid: '20' });
  assert.equal(calls[2].credentials, 'omit');
  assert.equal((await fetchSkip(video, opts)).cached, true);
  assert.deepEqual((await fetchSkip(video)).chapters, []);
});

test('av 投稿按 aid 与当前 P 的 cid 校验，失败仅影响章节，不缓存', async (t) => {
  const av = { ...video, id: 'av10', page: 2 };
  const right = { cid: 22, aid: 10 };
  const calls = mockFetch(t, pages, points({ ...right, aid: 11 }), pages, points({ ...right, cid: 20 }),
    pages, points({ ...right, view_points: Array(501).fill(chapter) }), pages, points(right));
  for (let i = 0; i < 3; i++) {
    const result = await fetchSkip(av, { chapters: true });
    assert.equal(result.ok, true);
    assert.equal(result.aid, 10);
    assert.equal(result.cid, 22);
    assert.equal(result.duration, 601);
    assert.equal(result.partial, true);
    assert.match(result.hint, /章节/);
    assert.deepEqual(result.chapters, []);
  }
  assert.deepEqual((await fetchSkip(av, { chapters: true })).chapters, [chapter]);
  assert.deepEqual(calls[1].params, { aid: '10', cid: '22' });
});

test('拒绝错误 BV、缺失 cid、异常时间，正常缺章节只给提示', async (t) => {
  mockFetch(t, pages, points({ bvid: 'BVABCD' }), pages, points({ cid: undefined }),
    pages, points({ view_points: [{ ...chapter, from: null }] }), pages, points({ view_points: undefined }));
  for (let i = 0; i < 3; i++) {
    const result = await fetchSkip(video, { chapters: true });
    assert.equal(result.partial, true);
    assert.deepEqual(result.chapters, []);
  }
  const empty = await fetchSkip(video, { chapters: true });
  assert.equal(empty.error, undefined);
  assert.match(empty.hint, /没有/);
  assert.deepEqual(empty.chapters, []);
});

test('主请求和章节请求超时均会中止，章节超时保留投稿信息', async (t) => {
  const waits = [];
  const hung = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    queueMicrotask(waits.at(-1).abort);
  });
  mockFetch(t, hung, pages, hung);
  t.mock.method(globalThis, 'setTimeout', (abort, ms) => waits.push({ abort, ms }));
  t.mock.method(globalThis, 'clearTimeout', () => {});
  assert.match((await fetchSkip(ep)).error, /超时/);
  const result = await fetchSkip(video, { chapters: true });
  assert.equal(result.ok, true);
  assert.equal(result.cid, 20);
  assert.match(result.error, /超时/);
  assert.ok(waits.at(-1).ms <= 3000);
});

test('匿名查询分组仅返回校验后的合集、投稿号和当前分 P 编号', async (t) => {
  const calls = mockFetch(t, view({ season_id: 8, ugc_season: { id: '8' }, pages: [...pages.data].reverse() }),
    view({ ugc_season: { id: 8 } }), view({ season_id: 9 }));
  const second = { ...video, page: 2 };
  const [first, same] = await Promise.all([fetchVideoGroup(second, 22), fetchVideoGroup(second, '22')]);
  assert.deepEqual(first, { ok: true, group: 'collection:8', aid: 18, cid: 22 });
  assert.deepEqual(same, first);
  assert.equal((await fetchVideoGroup(second, 22)).cached, true);
  assert.equal((await fetchVideoGroup(video, 20)).group, first.group);
  assert.equal((await fetchVideoGroup(second, 22, { force: true })).group, 'collection:9');
  assert.equal((await fetchVideoGroup(second, 22)).group, 'collection:9');
  for (const call of calls) {
    assert.equal(call.pathname, '/x/web-interface/view');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.cache, 'no-store');
    assert.deepEqual(call.params, { bvid: video.id });
  }
});

test('无合集时仅同一投稿分 P 共用分组，BV 和 av 会归一，不按 UP 主合并', async (t) => {
  const other = { ...video, id: 'av19' };
  const calls = mockFetch(t, view(), view({ season_id: 0 }), view({ aid: 19, season_id: '0' }));
  assert.equal((await fetchVideoGroup(video, 20)).group, 'video:18');
  assert.equal((await fetchVideoGroup({ ...video, id: 'av18', page: 2 }, 22)).group, 'video:18');
  assert.equal((await fetchVideoGroup(other, 20)).group, 'video:19');
  assert.deepEqual(calls.slice(1).map((c) => c.params), [{ aid: '18' }, { aid: '19' }]);
});

test('分组拒绝错号、错误或重复分 P、旧 cid、合集冲突和异常响应，失败允许重试', async (t) => {
  const errors = [
    view({ bvid: 'BVABCD' }), view({ aid: 0 }), view({ pages: undefined }), view({ pages: [{ cid: 20 }] }),
    view({ pages: [{ page: 1, cid: 22 }] }), view({ pages: [...pages.data, pages.data[0]] }),
    view({ season_id: 5, ugc_season: { id: 6 } }), view({ season_id: '9x' }),
    new Error('offline'), { code: -404, message: 'missing' },
  ];
  mockFetch(t, ...errors, view(), view(), view(), view());
  for (const ignored of errors) {
    const result = await fetchVideoGroup(video, 20);
    assert.equal(result.ok, false);
    assert.ok(result.error);
    assert.equal(result.group, undefined);
  }
  assert.equal((await fetchVideoGroup(video, 20)).ok, true);
  assert.match((await fetchVideoGroup(video, 22)).error, /cid/);
  assert.match((await fetchVideoGroup({ ...video, page: 2 }, 20)).error, /分 P/);
  assert.match((await fetchVideoGroup({ ...video, id: 'av19' }, 20)).error, /投稿编号/);
});

test('分组拒绝不完整请求和非普通投稿，校验失败不联网', async (t) => {
  mockFetch(t);
  for (const cid of [0, -1, null, undefined, '22x', true, {}, []]) {
    assert.equal((await fetchVideoGroup(video, cid)).ok, false);
  }
  for (const item of [null, ep, ss, { ...video, page: 0 }, { ...video, id: 'x' }, { ...video, id: ['BVabc'] }]) {
    assert.equal((await fetchVideoGroup(item, 20)).ok, false);
  }
});

test('后台按清单补注入，透传查询选项；预取忽略 force、复用缓存且失败可恢复', async (t) => {
  const files = ['lib/parse.js', 'lib/rules.js', 'content/engine.js', 'content/panel.js', 'content/content.js'];
  const main = ['content/main-world.js'];
  const sent = [];
  let listener;
  const before = globalThis.chrome;
  t.after(() => {
    if (before === undefined) delete globalThis.chrome;
    else globalThis.chrome = before;
  });
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ content_scripts: [{ world: 'MAIN', js: main }, { js: files, matches: [] }] }),
      onMessage: { addListener: (fn) => { listener = fn; } },
      onInstalled: { addListener: () => {} },
    },
    scripting: { executeScript: async ({ files }) => { if (files) sent.push(files); return []; } },
  };
  mockFetch(t, pages, points(), pages, points({ view_points: [] }), view({ season_id: 9 }), view(),
    pages, pages, new Error('章节超时'), pages, points({ cid: 22 }),
    new Error('离线'), season(episode(12)));
  await import('../background.js');
  const send = (msg) => new Promise((resolve) => assert.equal(listener(msg, {}, resolve), true));
  assert.equal((await send({ cmd: 'ensureInjected', tabId: 17 })).injected, true);
  assert.deepEqual(sent, [main, files]);
  const msg = { cmd: 'getSkip', media: video, chapters: true };
  assert.deepEqual((await send(msg)).chapters, [chapter]);
  assert.equal((await send(msg)).cached, true);
  assert.deepEqual((await send({ ...msg, force: true })).chapters, []);
  const group = { cmd: 'getVideoGroup', media: video, cid: 20 };
  assert.equal((await send(group)).group, 'collection:9');
  assert.equal((await send(group)).cached, true);
  assert.equal((await send({ ...group, force: true })).group, 'video:18');

  const second = { kind: 'video', id: video.id, page: 2 };
  const prefetch = { cmd: 'prefetch', media: second, force: true };
  assert.deepEqual(await send(prefetch), { ok: true });
  assert.deepEqual(await send(prefetch), { ok: true });
  const warmed = await send({ cmd: 'getSkip', media: second });
  assert.equal(warmed.cached, true);
  assert.equal(warmed.cid, 22);
  assert.deepEqual(warmed.endingPeers, [{ page: 1, cid: '20', duration: 15500 }]);
  assert.deepEqual(warmed.chapters, []);

  // 章节模式的 key 独立。部分失败和整个请求失败都不写缓存，正式查询能重试。
  assert.deepEqual(await send({ ...prefetch, chapters: true }), { ok: false });
  const recovered = await send({ ...msg, media: second });
  assert.equal(recovered.cached, undefined);
  assert.deepEqual(recovered.chapters, [chapter]);
  assert.deepEqual(await send({ ...prefetch, media: ep }), { ok: false });
  const official = await send({ cmd: 'getSkip', media: ep });
  assert.equal(official.cached, undefined);
  assert.equal(official.segments.length, 2);
});

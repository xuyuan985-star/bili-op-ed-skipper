import test from 'node:test';
import assert from 'node:assert/strict';
import { compareEndings, loadEnding } from '../lib/ending.js';
import '../lib/parse.js';
import '../lib/rules.js';
import '../content/engine.js';

function hash(i) {
  let x = Math.imul(i ^ 0x68967ac4, 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

function part(page, { duration = 1647, length = 377, extra = 0, staticLead = 0 } = {}) {
  const frames = [];
  for (let t = duration - 507; t < duration; t += 5) {
    const left = duration - t;
    const shared = left <= length && left > extra;
    const value = shared ? left > length - staticLead ? hash(8000) : hash(left) : hash(left + 20000 * page);
    frames.push([t, value]);
  }
  return { page, cid: String(100 + page), duration, frames };
}

test('空库多 P 片尾按倒计时对齐，低信息转场只允许一格，保留首格安全余量', () => {
  const a = part(1), b = part(2), c = part(3, { duration: 1817 });
  for (const p of [a, b, c]) p.frames.find(([time]) => p.duration - time === 367)[1] = null;
  assert.deepEqual(compareEndings(b, [a, c]), { type: 'ed', from: 1271, to: 1647, votes: 2 });
  assert.equal(compareEndings(b, [a, b, { ...c, cid: a.cid }]).votes, 1);
  for (const p of [a, b, c]) p.frames.at(-7)[1] = null;
  assert.equal(compareEndings(a, [b, c]), null);
});

test('不同正文或彩蛋、仅尾卡相似、整段重复且不见起点都不跳', () => {
  const a = part(1), b = part(2);
  for (const c of [part(3, { length: 0 }), part(3, { length: 12 }), part(3, { extra: 25 }), part(3, { extra: 3 })]) {
    assert.equal(compareEndings(c, [a, b]), null);
  }
  for (const length of [420, 520]) {
    const [x, y, z] = [1, 2, 3].map(page => part(page, { length }));
    assert.equal(compareEndings(x, [y, z]), null);
  }
  for (const p of [a, b]) p.frames.at(-1)[1] = null;
  assert.equal(compareEndings(a, [b]), null);
});

test('连续固定机位不并入动态片尾，静止或短循环不构成片尾', () => {
  const [a, b, c] = [1, 2, 3].map(page => part(page, { staticLead: 130 }));
  const result = compareEndings(b, [a, c]);
  assert.ok(result && result.from >= 1400 && result.from <= 1411);
  for (const period of [1, 2, 3]) {
    for (const p of [a, b, c]) for (const row of p.frames) if (row[0] >= 1270) row[1] = hash(row[0] % period);
    assert.equal(compareEndings(b, [a, c]), null);
  }
});

test('多画面的循环背景不能代替片尾，动态片尾之后的循环背景可以保留', () => {
  for (const [length, period] of [[117, 4], [117, 8], [377, 9]]) {
    const [a, b, c] = [1, 2, 3].map(page => part(page, { length }));
    for (const p of [a, b, c]) for (const row of p.frames) {
      if (p.duration - row[0] <= length) row[1] = hash(Math.floor(row[0] / 5) % period);
    }
    assert.equal(compareEndings(a, [b, c]), null, '每轮 ' + period + ' 格');
    if (length === 377) {
      for (const p of [a, b, c]) p.frames.find(([time]) => time === 1270 + period * 5)[1] = null;
      assert.equal(compareEndings(a, [b, c]), null, '第二轮开头遇到淡出也能识别循环');
    }
  }
  const [a, b, c] = [1, 2, 3].map(page => part(page));
  for (const p of [a, b, c]) for (const row of p.frames) {
    if (row[0] === 1280) row[1] = null;
    if (row[0] >= 1340) row[1] = hash(Math.floor(row[0] / 5) % 4);
  }
  assert.deepEqual(compareEndings(a, [b, c]), { type: 'ed', from: 1271, to: 1647, votes: 2 });
});

test('片尾起点前的两个不同画面必须相邻，不能拿更早的稀疏样本凑数', () => {
  for (const missing of [1260, 1265]) {
    const [a, b, c] = [1, 2, 3].map(page => part(page));
    for (const p of [a, b, c]) p.frames = p.frames.filter(([time]) => time !== missing);
    assert.equal(compareEndings(a, [b, c]), null);
  }
});

test('参考分 P 的末图只剩一格不同画面时，补读前一张图集确认起点', async t => {
  const parts = [1, 2, 3].map(page => part(page, { duration: page === 1 ? 1652 : 1647, length: 142 }));
  const sheets = [];
  // 用模拟的缩略图解码器保留实际网络路径、图号和取格逻辑。模拟帧头末尾两字节标识分 P 和图号。
  t.mock.method(globalThis, 'fetch', async url => {
    const u = new URL(url);
    if (u.hostname === 'api.bilibili.com') {
      const cid = u.searchParams.get('cid');
      const { duration } = parts.find(p => p.cid === cid);
      return Response.json({ code: 0, data: {
        cid, index: [0, ...Array.from({ length: Math.ceil(duration / 5) }, (_, i) => i * 5)],
        image: [1, 2, 3, 4].map(n => '//bimp.hdslb.com/videoshotpvhdboss/' + cid + '_sample-000' + n + '.jpg'),
        img_x_len: 10, img_y_len: 10, img_x_size: 8, img_y_size: 8,
      } });
    }
    const [, cid, sheet] = u.pathname.match(/\/(\d+)_sample-000(\d)\.jpg$/);
    sheets.push(cid + '/' + sheet);
    return new Response(Uint8Array.of(255, 216, 255, 192, 0, 11, 8, 0, 80, 0, 80, 1, 1, 1, 1, cid, sheet));
  });
  const canvas = globalThis.OffscreenCanvas, decoder = globalThis.createImageBitmap;
  t.after(() => {
    if (canvas) globalThis.OffscreenCanvas = canvas;
    else delete globalThis.OffscreenCanvas;
    if (decoder) globalThis.createImageBitmap = decoder;
    else delete globalThis.createImageBitmap;
  });
  globalThis.OffscreenCanvas = class { getContext() { return {}; } };
  globalThis.createImageBitmap = async blob => {
    const [cid, sheet] = new Uint8Array(await blob.arrayBuffer()).slice(-2);
    return { width: 80, height: 80, close() {}, frames: parts[cid - 101].frames, sheet };
  };
  t.mock.method(globalThis.BiliOpedSampler, 'previewHash', (bitmap, ctx, x, y) => {
    const time = ((bitmap.sheet - 1) * 100 + y / 8 * 10 + x / 8) * 5;
    return bitmap.frames.find(row => row[0] === time)?.[1] ?? null;
  });
  const [current, ...peers] = parts;
  const result = await loadEnding({ ...current, id: 'BVSheetEdge', peers });
  assert.deepEqual(result.segment, { type: 'ed', from: 1511, to: 1652, votes: 2 });
  assert.deepEqual(sheets.sort(), ['101/3', '101/4', '102/3', '102/4', '103/3', '103/4']);
  // 只替换参考 P2 的最后两格，模拟当前分 P 与其中一份记忆在结尾分岔。
  for (const row of peers[0].frames.slice(-2)) row[1] = ~row[1] >>> 0;
  const changed = await loadEnding({ ...current, id: 'BVSheetEdge', peers }, true);
  assert.deepEqual(changed.differentTails, ['102']);
  assert.equal(changed.segment.votes, 1);
});

test('参考分 P 给出不同起点、取样过稀、时间戳偏离都不套用长区间', () => {
  const a = part(1), b = part(2), c = part(3, { length: 207 });
  assert.equal(compareEndings(a, [b, c]), null);
  assert.equal(compareEndings(a, [{ ...b, frames: b.frames.filter((_, i) => i % 2) }]), null);
  assert.equal(compareEndings(a, [{ ...b, duration: 1644 }]), null);
  assert.equal(compareEndings(a, [a, null]), null);
});

test('分 P 自动跳过必须有两票，人工、固定时长、章节、仅提示偏好均优先', () => {
  const select = (votes, settings = {}, options = {}) => globalThis.BiliOpedRules.selectSegments({
    media: { key: 'v:bvexample:p2', kind: 'video' }, duration: 1647, info: { ok: true, chapters: [] },
    settings: { ...globalThis.BiliOpedParse.SETTINGS_DEFAULTS, ...settings },
    peerEnding: { type: 'ed', from: 1271, to: 1647, votes }, ...options,
  })[0];
  assert.equal(select(2).src, 'peerEnding');
  assert.equal(select(1).src, 'peerEndingHint');
  assert.equal(select(2, { ugcEnding: 'suggest' }).src, 'peerEndingHint');
  assert.equal(select(2, { ugcEnding: 'off' }), undefined);
  for (const ugcFingerprint of ['cautious', 'suggest']) {
    assert.equal(select(2, { ugcFingerprint }).src, 'peerEndingHint');
  }
  assert.equal(select(2, { fixedEdSec: 90 }).src, 'fixed');
  assert.equal(select(2, {}, { local: { ed: { from: 1500, to: 1600 } } }).src, 'manual');
  assert.equal(select(2, {}, { series: { ed: { from: 1500, to: 1600 } } }).src, 'series');
  const info = { ok: true, chapters: [{ content: '彩蛋', from: 1640, to: 1647 }] };
  assert.equal(select(2, {}, { info }), undefined);
  let calls = 0;
  const video = { duration: 1647, currentTime: 1272, readyState: 4 };
  const engine = new globalThis.BiliOpedEngine({ send() { calls++; return 'player'; }, current: () => true, notify() {} });
  engine.step(video, [select(1)], globalThis.BiliOpedParse.SETTINGS_DEFAULTS, false);
  assert.equal(calls, 0);
  engine.step(video, [select(2)], globalThis.BiliOpedParse.SETTINGS_DEFAULTS, false);
  assert.equal(calls, 1);
});

test('片尾图集能否决同一参考集的指纹外推，不影响其他集、明确的较早终点和人工规则', () => {
  const select = (peer, to, local) => globalThis.BiliOpedRules.selectSegments({
    media: { key: 'v:bvexample:p2', kind: 'video' }, duration: 600, info: { ok: true, chapters: [] },
    settings: { ...globalThis.BiliOpedParse.SETTINGS_DEFAULTS, ugcFingerprint: 'auto' },
    fingerprints: [{ type: 'ed', signal: 'visual', predicted: true, from: 576, to, peer }],
    differentTails: ['101'], local,
  })[0];
  assert.equal(select('101', 600).src, 'visualHint');
  assert.equal(select('101', 599.5).src, 'visualHint');
  assert.equal(select('101', 588).src, 'visual');
  assert.equal(select('103', 600).src, 'visual');
  assert.equal(select('101', 600, { ed: { from: 576, to: 590 } }).src, 'manual');
});

test('超时或断线允许稍后补查，HTTP 拒绝和无预览数据都不自动补查', async t => {
  const media = {
    id: 'BVExample', page: 2, cid: '32', duration: 1647,
    peers: [{ cid: '33', page: 3, duration: 1647 }],
  };
  let fail = () => { throw new TypeError('network'); };
  const fetch = t.mock.method(globalThis, 'fetch', async () => fail());
  assert.deepEqual(await loadEnding(media), { ok: false, retryable: true });
  assert.equal(fetch.mock.callCount(), 4);
  fail = () => new Response('', { status: 403 });
  assert.deepEqual(await loadEnding(media), { ok: false, retryable: false });
  fail = () => Response.json({ code: 0, data: {} });
  assert.deepEqual(await loadEnding(media), { ok: false, retryable: false });
  assert.equal(fetch.mock.callCount(), 8);
});

test('无合规候选时不联网', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected request'); });
  const media = { id: 'BVExample', page: 2, cid: '32', duration: 1647 };
  for (const peers of [[], [media], [{ ...media, cid: '99' }], [{ ...media, page: 5 }],
    [{ cid: ['99'], page: 3, duration: 1647 }], [{ cid: '88', page: 1, duration: 12 }]]) {
    assert.equal((await loadEnding({ ...media, peers })).ok, false);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

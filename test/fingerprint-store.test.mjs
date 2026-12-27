// 仅模拟扩展存储，不使用本机浏览器数据或真实媒体。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintRequest } from '../lib/fingerprint-store.js';

const group = 'collection:5';
const clip = { group, cid: '11', duration: 1000, key: 'v:bv123:p1' };
const one = { ...clip, cmd: 'fp', action: 'save', epoch: 0, rows: [[0, 1, null]] };
const op = { type: 'op', from: 0, to: 45, signal: 'audio', peer: '10' };
const ed = { type: 'ed', from: 950, to: 1000, signal: 'visual', peer: '12' };
const load = (extra) => fingerprintRequest({ ...clip, cmd: 'fp', action: 'load', cid: '30', ...extra });
const save = (extra) => fingerprintRequest({ ...one, ...extra });
const clear = () => fingerprintRequest({ cmd: 'fp', action: 'clear' });

function setup(t, initial = {}) {
  const data = structuredClone(initial);
  const before = globalThis.chrome;
  const local = {
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return structuredClone(Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]])));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const k of keys) delete data[k]; },
  };
  globalThis.chrome = { storage: { local } };
  t.after(() => {
    if (before === undefined) delete globalThis.chrome;
    else globalThis.chrome = before;
  });
  return data;
}

test('跨标签并行追加不覆盖，相同时间合并音画值，区间按类型更新', async (t) => {
  setup(t);
  assert.deepEqual(await load(), { ok: true, epoch: 0, history: [] });
  const updates = await Promise.all([
    save({ rows: [[1800, null, 3], [1, 9, null], [0, 1, 5]], learned: [op] }),
    save({ cid: 11, rows: [[0, 4, null], [1, null, 0xffffffff]], learned: [ed] }),
    save({ rows: [], learned: [{ ...op, to: 46, unrelated: true }] }),
    save({ rows: [[1800, 0, null]] }),
  ]);
  assert.ok(updates.every((result) => result.ok));
  const result = await load();
  assert.deepEqual(result.history, [{
    ...clip, rows: [[0, 4, 5], [1, 9, 0xffffffff], [1800, 0, 3]],
    learned: [{ ...op, to: 46 }, ed],
  }]);
  assert.deepEqual((await load({ cid: 11 })).history, []);
});

test('仅返回同组其他分 P，cid 相同但分组或时长变更时旧数据不混入', async (t) => {
  setup(t);
  await save({ learned: [op] });
  await save({ cid: '22', key: 'v:bv123:p2' });
  assert.deepEqual((await load({ cid: 11 })).history.map((c) => c.cid), ['22']);
  await save({ duration: 900, rows: [[1, 20, 50]] });
  const [updated] = (await load({ cid: '22' })).history;
  assert.deepEqual(updated.rows, [[1, 20, 50]]);
  assert.deepEqual(updated.learned, []);
  const custom = 'custom:我的视频 1_a-B';
  await save({ group: custom, duration: 900, rows: [[2, 30, 60]] });
  assert.deepEqual((await load()).history.map((c) => c.cid), ['22']);
  assert.deepEqual((await load({ group: custom })).history[0].rows, [[2, 30, 60]]);
  for (const valid of ['video:3', 'post:BV126nt6GE4W', 'post:av300', 'custom:' + '甲'.repeat(32)]) {
    assert.equal((await save({ group: valid })).ok, true);
    assert.equal((await load({ group: valid })).history.length, 1);
  }
});

test('清空保留其他存储并使排队或迟到的旧写入失效', async (t) => {
  const initial = { marks: { 'v:bv123:p1': { op } }, disabled: { 'ep:42': true }, unrelated: 'stay' };
  const data = setup(t, { ...initial, 'fpClip:99': { cid: '99' } });
  const [first, cleared, old, result] = await Promise.all([save(), clear(), save(), load()]);
  assert.equal(first.ok, true);
  assert.equal(cleared.ok, true);
  assert.equal(old.ok, false);
  assert.deepEqual(result, { ok: true, epoch: 1, history: [] });
  assert.deepEqual(data, { ...initial, fpEpoch: 1, fpIndex: [] });
  assert.equal((await save({ epoch: 1 })).ok, true);
  assert.equal((await load()).history.length, 1);
  assert.equal((await clear()).ok, true);
  assert.equal((await load()).epoch, 2);
});

test('拒绝无效分组、投稿、指纹、越界时间和自匹配，不部分写入', async (t) => {
  setup(t);
  await save();
  const invalid = [
    { duration: NaN }, { duration: -20 }, { cid: null }, { cid: '0' }, { key: 'ep:11' },
    { epoch: undefined }, { action: 'unknown' }, { rows: 'abc' }, { rows: [[2, true, 7]] },
    { rows: [[2, 0, -1]] }, { rows: [[2, 0x100000000, 6]] }, { rows: [[2, null, null]] },
    { rows: [[1, 2, 3], [500, 7]] }, { rows: [[-1, 2, null]] }, { rows: [[2.2, 7, null]] },
    { rows: [[599, 7, 6], [600, 7, 6]] }, { rows: [[1399, 7, 6]] }, { rows: [[2000, 7, 6]] },
    { learned: [{ ...ed, peer: '11' }] }, { learned: [{ ...ed, to: 1001 }] },
    { learned: [{ ...op, type: 'episode' }] }, { learned: [{ ...op, signal: 'unknown' }] },
    ...['custom:', 'custom:  ', 'custom:短片?', 'custom:' + '甲'.repeat(33), 'video:0', 'collection:a',
      'post:bad', 'user:1'].map((value) => ({ group: value })),
  ];
  for (const item of invalid) {
    const result = await save(item);
    assert.equal(result.ok, false, JSON.stringify(item));
    assert.ok(result.error);
  }
  assert.deepEqual((await load()).history, [{ ...clip, rows: one.rows, learned: [] }]);
  assert.equal((await save({ rows: [[599, 1, 2], [1400, 1, 2], [1999, 1, 2]] })).ok, true);
  assert.equal((await save({ duration: 100.3, rows: [[70, 1, 2], [130, 1, 2], [200, 1, 2]] })).ok, true);
  assert.equal((await save({ duration: 100.3, rows: [[71, 1, 2]] })).ok, false);
});

test('满组优先保留已学到的片段和较完整样本，新集仍能连续追加', async (t) => {
  const data = setup(t);
  await save({ cid: '1', learned: [op] });
  for (let cid = 2; cid <= 6; cid++) {
    await save({ cid, rows: Array.from({ length: cid }, (_, i) => [i, 1, 2]) });
  }
  await save({ cid: '7' });
  await save({ cid: '7', rows: [[1, 1, null]] });
  const history = (await load()).history;
  assert.equal(history.length, 6);
  assert.equal(history[0].cid, '1');
  assert.equal(history.find((c) => c.cid === '7').rows.length, 2);
  assert.ok(!history.some((c) => c.cid === '2'));
  assert.ok(!('fpClip:2' in data));
});

test('满组时两个新标签页交替追加，不能互相驱逐未完成的样本', async (t) => {
  setup(t);
  for (let cid = 1; cid <= 6; cid++) await save({ cid, learned: [op] });
  for (let bin = 0; bin < 3; bin++) {
    for (const cid of [7, 8]) {
      const result = await fingerprintRequest({ ...one, cid, rows: [[bin, 1, null]] }, cid + 100);
      assert.equal(result.ok, true);
    }
  }
  const history = (await load()).history;
  assert.equal(history.length, 6);
  for (const cid of ['7', '8']) assert.equal(history.find((c) => c.cid === cid).rows.length, 3);
  await clear();
});

test('跨组总量不超过 40 条，访问时按最后写入时间清理 30 天前样本', async (t) => {
  const data = setup(t);
  const day = 24 * 60 * 60 * 1000;
  let now = 100 * day;
  t.mock.method(Date, 'now', () => now);
  for (let i = 1; i <= 43; i++) await save({ cid: i, group: 'video:' + i });
  assert.equal(data.fpIndex.length, 40);
  assert.equal(Object.keys(data).filter((k) => k.startsWith('fpClip:')).length, 40);
  now += 29 * day;
  assert.equal((await load({ group: 'video:43' })).history.length, 1);
  await save({ cid: 42, group: 'video:42' });
  now += day;
  assert.deepEqual((await load({ group: 'video:43' })).history, []);
  assert.deepEqual(data.fpIndex.map((item) => item.cid), ['42']);
  assert.ok(!('fpClip:43' in data));
});

test('后台消息异步响应，存储异常后可重试', async (t) => {
  setup(t);
  const local = chrome.storage.local;
  const set = local.set;
  let listener;
  chrome.runtime = {
    getManifest: () => ({ content_scripts: [{ world: 'MAIN', js: [] }, { js: ['content/content.js'] }] }),
    onMessage: { addListener: (fn) => { listener = fn; } },
    onInstalled: { addListener: () => {} },
  };
  await import('../background.js');
  const send = (msg) => new Promise((resolve) => assert.equal(listener(msg, {}, resolve), true));
  local.set = async () => { throw new Error('quota'); };
  assert.deepEqual(await send(one), { ok: false, error: 'quota' });
  local.set = set;
  assert.deepEqual(await send(one), { ok: true });
  assert.equal((await send({ ...one, action: 'load', cid: 22 })).history.length, 1);
  assert.deepEqual(await send({ cmd: 'fp', action: 'clear' }), { ok: true });
});

test('从 1.5.0 升级后保留原始指纹和人工标记，读取和追加时都不复用旧自动边界', async (t) => {
  const marks = { [clip.key]: { op: { from: 0, to: 9 } } };
  const legacy = { ...clip, rows: [[0, 44, 33]], learned: [op] };
  const data = setup(t, {
    'fpClip:11': legacy, marks,
    fpIndex: [{ group, cid: '11', at: Date.now(), learned: 1, count: 1, coverage: 0.1 }],
  });
  assert.deepEqual((await load()).history, [{ ...legacy, learned: [] }]);
  await save({ rows: [[1, 5, null]], learned: [ed] });
  const [updated] = (await load()).history;
  assert.deepEqual(updated.learned, [ed]);
  assert.deepEqual(updated.rows, [[0, 44, 33], [1, 5, null]]);
  assert.deepEqual(data.marks, marks);
});

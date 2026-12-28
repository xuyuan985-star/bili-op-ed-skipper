import test from 'node:test';
import assert from 'node:assert/strict';
import { editMarks, editPreference } from '../lib/mark-store.js';

const op = { from: 0, to: 32, at: 12 }, ed = { from: 810, to: 899 };
const patch = (...changes) => editMarks({ cmd: 'editMarks', action: 'patch', changes });
const change = (key, before, after) => ({ key, before, after });
const wipe = (marks) => editMarks({ action: 'wipe', expected: JSON.stringify(marks) });
const setPref = (field, key, value) => editPreference({ cmd: 'editPreference', field, key, value });

function storage(t, marks = {}) {
  const previous = globalThis.chrome;
  const data = { marks, writes: 0 };
  const local = {
    async get(defaults) {
      const result = { ...defaults };
      for (const key of Object.keys(result)) if (Object.hasOwn(data, key)) result[key] = structuredClone(data[key]);
      return result;
    },
    async set(next) {
      await new Promise((resolve) => setImmediate(resolve));
      data.writes++;
      Object.assign(data, structuredClone(next));
    },
  };
  globalThis.chrome = { storage: { local } };
  t.after(() => {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  return data;
}

test('并发编辑不同集保留双方结果，同一集旧快照拒绝覆盖，字段顺序不影响比较', async (t) => {
  const db = storage(t, { 'ep:1': { ed, op: { at: 12, to: 32, from: 0 } } });
  const results = await Promise.all([
    patch(change('ep:1', { op, ed }, { ed })),
    patch(change('ep:2', null, { op })),
    patch(change('ep:1', { op, ed }, null)),
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, true, false]);
  assert.deepEqual(db.marks, { 'ep:1': { ed }, 'ep:2': { op } });
  assert.deepEqual(results[1].marks, db.marks);
  assert.equal(db.writes, 2);
});

test('单集和共享规则整批核验，任一时间戳变动均不写入', async (t) => {
  const db = storage(t, { 'ep:1': { op }, 'series:5': { op } });
  const first = change('ep:1', { op }, null);
  assert.equal((await patch(first, change('series:5', { op: { ...op, at: 11 } }, null))).ok, false);
  assert.equal(db.writes, 0);
  assert.equal((await patch(first, change('series:5', { op }, null))).ok, true);
  assert.deepEqual(db.marks, {});
});

test('拒绝旧键、原型键、非法区间、重复键和超量修改，整批不落盘', async (t) => {
  const db = storage(t);
  const good = change('ep:1', null, { op });
  for (const key of ['ss:7', 'ss:7@9', 'v:BV123:p1', '__proto__', 'constructor', 'toString']) {
    assert.equal((await patch(good, change(key, null, { ed }))).ok, false);
  }
  for (const changes of [[], [good, good], [good, change('ep:2', null, { op }), change('ep:3', null, { ed })],
    [change('ep:1', null, { op: { from: 40, to: 20 } })], [null]]) {
    assert.equal((await patch(...changes)).ok, false);
  }
  assert.equal(db.writes, 0);
});

test('导入保留其他页面的新增记录，冲突有变时要求重确认，过期全清无效', async (t) => {
  const original = { 'ep:1': { op } };
  const db = storage(t, original);
  const incoming = { ...op, to: 50 };
  const text = JSON.stringify({ 'ep:1': { op: incoming, ed }, 'ss:7': { op } });
  const request = { action: 'import', text, expectedConflicts: JSON.stringify([['ep:1', 'op', op, incoming]]) };
  const [, result, stale, outdated] = await Promise.all([
    patch(change('ep:2', null, { ed })), editMarks(request), editMarks(request), wipe(original),
  ]);
  const marks = { 'ep:1': { op: incoming, ed }, 'ep:2': { ed } };
  assert.deepEqual(result, { ok: true, marks, added: 1, replaced: 1, skipped: 1 });
  assert.equal(stale.ok, false);
  assert.equal(outdated.ok, false);
  assert.deepEqual(db.marks, marks);
  assert.deepEqual(await wipe(marks), { ok: true, marks: {} });
});

test('存储失败不泄露底层异常，也不影响下一个请求', async (t) => {
  const db = storage(t);
  t.mock.method(chrome.storage.local, 'set', async () => { throw new Error('PRIVATE'); }, { times: 1 });
  const [failed, success] = await Promise.all([
    patch(change('ep:1', null, { op })), patch(change('ep:2', null, { ed })),
  ]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /失败/);
  assert.doesNotMatch(failed.error, /PRIVATE/);
  assert.equal(success.ok, true);
  assert.deepEqual(db.marks, { 'ep:2': { ed } });
});

test('多个页面并发禁用、启用和改系列名，各自仅变更指定视频', async (t) => {
  const db = storage(t, { 'ep:1': { op } });
  db.disabled = { 'ep:4': true, 'ep:5': true };
  db.fpAliases = { av1: '旧系列', BV1ab: '已有系列' };
  const results = await Promise.all([
    setPref('disabled', 'v:bv1ab:p2', true),
    setPref('disabled', 'v:bv1ab:p3', true),
    setPref('disabled', 'ep:4', false),
    setPref('disabled', 'cheese:ep:2', true),
    setPref('disabled', 'cheese:ss:3:p1', true),
    setPref('fpAliases', 'BV1Ab', '蜡笔小新 1'),
    setPref('fpAliases', 'av2', '系列_2-A'),
    setPref('fpAliases', 'av1', ''),
  ]);
  assert.deepEqual(results, [true, true, false, true, true, '蜡笔小新 1', '系列_2-A', ''].map((value) => ({ ok: true, value })));
  assert.deepEqual(db.disabled, { 'ep:5': true, 'v:bv1ab:p2': true, 'v:bv1ab:p3': true, 'cheese:ep:2': true, 'cheese:ss:3:p1': true });
  assert.deepEqual(db.fpAliases, { BV1ab: '已有系列', BV1Ab: '蜡笔小新 1', av2: '系列_2-A' });
  assert.deepEqual(db.marks, { 'ep:1': { op } });
});

test('拒绝伪造字段、非法键、错误类型和损坏的设置表', async (t) => {
  const db = storage(t);
  for (const key of ['ss:7', 'ss:7@9', 'series:1', 'ugc:BV1', 'v:BV123:p1', 'v:av0:p1', 'ep:0', '__proto__', null]) {
    assert.equal((await setPref('disabled', key, true)).ok, false);
  }
  for (const key of ['ep:1', 'BV1:p1', 'av0', 'av-9', 'constructor', '__proto__', ['BV1']]) {
    assert.equal((await setPref('fpAliases', key, 'test')).ok, false);
  }
  for (const value of [0, null, true, ' x ', 'x/y', 'x'.repeat(33)]) {
    assert.equal((await setPref('fpAliases', 'BV1', value)).ok, false);
  }
  assert.equal((await setPref('disabled', 'ep:1', 'false')).ok, false);
  assert.equal((await setPref('marks', 'ep:1', true)).ok, false);
  db.disabled = [];
  db.fpAliases = null;
  assert.equal((await setPref('disabled', 'ep:1', true)).ok, false);
  assert.equal((await setPref('fpAliases', 'av1', 'a')).ok, false);
  assert.equal(db.writes, 0);
});

test('设置写入失败后继续按顺序处理同一视频，清除不恢复旧值', async (t) => {
  const db = storage(t);
  t.mock.method(chrome.storage.local, 'set', async () => { throw new Error('PRIVATE'); }, { times: 1 });
  const [failed, saved, removed] = await Promise.all([
    setPref('disabled', 'ep:1', true), setPref('disabled', 'ep:2', true), setPref('disabled', 'ep:2', false),
  ]);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.error, /PRIVATE/);
  assert.equal(saved.ok && removed.ok, true);
  assert.deepEqual(db.disabled, {});
  assert.equal(db.writes, 2);
});

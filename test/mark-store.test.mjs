import test from 'node:test';
import assert from 'node:assert/strict';
import { editMarks } from '../lib/mark-store.js';

const op = { from: 0, to: 32, at: 12 }, ed = { from: 810, to: 899 };
const patch = (...changes) => editMarks({ cmd: 'editMarks', action: 'patch', changes });
const change = (key, before, after) => ({ key, before, after });
const wipe = (marks) => editMarks({ action: 'wipe', expected: JSON.stringify(marks) });

function storage(t, marks = {}) {
  const previous = globalThis.chrome;
  const data = { marks, writes: 0 };
  const local = {
    async get() { return { marks: structuredClone(data.marks) }; },
    async set(next) {
      await new Promise((resolve) => setImmediate(resolve));
      data.writes++;
      data.marks = structuredClone(next.marks);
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

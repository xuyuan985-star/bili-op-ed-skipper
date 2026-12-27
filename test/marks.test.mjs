import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/marks.js';

const { parse, plan } = globalThis.BiliOpedMarks;
const op = { from: 0, to: 12.5, at: 123 };
const ed = { from: 360, to: 440 };
const read = (data) => parse(JSON.stringify(data));

test('标记往返保留小数秒、可选时间戳、分 P 和独立系列规则', () => {
  const keys = ['ep:18', 'v:av2:p1', 'v:bv1abc:p3', 'series:7', 'cheese:ep:1', 'cheese:ss:5:p3', 'ugc:20', 'ugc:BV1aAB'];
  const original = Object.fromEntries(keys.map((key) => [key, { op, ed }]));
  const result = plan({}, read(original));
  assert.deepEqual(result.marks, original);
  assert.equal(result.added, keys.length * 2);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.skipped, 0);
});

test('仅转换能定位的旧单集，歧义键不会变成整季规则', () => {
  const result = plan({}, read({
    'ss:9@123': { op }, 'ep:123': { ed }, 'ss:9@p2': { ed }, 'ss:9': { op }, 'cheese:ss:8': { ed },
    'v:BV123aB:p2': { op },
  }));
  assert.deepEqual(result.marks, { 'ep:123': { op, ed }, 'v:bv123ab:p2': { op } });
  assert.equal(result.skipped, 3);
  assert.throws(() => read({ 'ss:9': { op } }), /无法确定/);
  assert.throws(() => read({ 'ss:9@123': { op }, 'ep:123': { op: ed } }), /冲突/);
});

test('按 OP/ED 合并，不改原对象，冲突确认内容包含新旧区间', () => {
  const current = { 'ep:5': { op, ed }, 'ep:6': { ed }, 'ep:7': { op } };
  const original = structuredClone(current);
  const replacement = { from: 2, to: 21 };
  const parsed = read({ 'ep:5': { op: replacement }, 'ep:6': { op }, 'ep:7': { op: { ...op, at: 124 } } });
  const result = plan(current, parsed);
  assert.deepEqual(result.marks, { 'ep:5': { op: replacement, ed }, 'ep:6': { op, ed }, 'ep:7': { op } });
  assert.deepEqual(result.conflicts, [['ep:5', 'op', op, replacement]]);
  assert.equal(result.added, 1);
  assert.deepEqual(current, original);
  const repeat = plan(result.marks, parsed);
  assert.equal(repeat.added, 0);
  assert.deepEqual(repeat.conflicts, []);
});

test('拒绝无效媒体键、非法字段、原型键和异常格式，拒绝整批写入', () => {
  for (const key of ['__proto__', 'prototype', 'constructor', 'toString', 'ep:0', 'ep:1x', 'ep:01',
    'ep:9007199254740992', 'v:av1:p0', 'v:bv1:p-1', 'v:bv1:p1/path', 'ugc:avABC', 'series:-1', 'ss:2@0']) {
    assert.throws(() => read({ 'ep:1': { op }, [key]: { op } }), key);
  }
  for (const text of ['[]', 'null', '{}', '{', '{"ep:1":{"__proto__":{"evil":true}}}',
    '{"ep:1":{"op":{"from":0,"to":3,"constructor":{}}}}', '{"ep:1":{"op":{"from":0,"to":1e400}}}']) {
    assert.throws(() => parse(text), text);
  }
  for (const entry of [null, [], {}, { mark: op }, { op: [] }, { op: null }, { op: { from: '0', to: 10 } },
    { op: { from: -1, to: 3 } }, { op: { from: 2, to: 3 } }, { op: { ...op, at: 'x' } }]) {
    assert.throws(() => read({ 'ep:1': entry }));
  }
  assert.equal({}.evil, undefined);
});

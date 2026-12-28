import test from 'node:test';
import assert from 'node:assert/strict';
import '../lib/parse.js';
import '../content/engine.js';

function fixture({ via = 'player', type = 'op', src = 'official', edAction = 'jump' } = {}) {
  const video = { currentTime: 11, duration: 130, currentSrc: 'first', readyState: 4, playbackRate: 1 };
  const seg = { from: 10, to: 60, type, src };
  const settings = { ...globalThis.BiliOpedParse.SETTINGS_DEFAULTS, edAction };
  let valid = true, now = 0;
  const calls = [], messages = [];
  const engine = new globalThis.BiliOpedEngine({
    send(action, target) { calls.push([action, target]); return via; },
    current: (v) => valid && v === video,
    notify: (text) => messages.push(text),
    now: () => now,
  });
  const step = (ms = 0, suspended = false) => {
    now += ms;
    engine.step(video, [seg], settings, suspended);
  };
  return { video, seg, settings, calls, messages, engine, step, invalidate: () => { valid = false; } };
}

test('等待播放器确认时调高延迟，不提前执行原生补跳，达到新时间后仍可跳过', () => {
  const { step, video, engine, settings, calls } = fixture();
  step();
  settings.delaySec = 5;
  step(700);
  assert.equal(video.currentTime, 11);
  assert.equal(engine.active, null);
  video.currentTime = 14.9;
  step(300);
  assert.equal(calls.length, 1);
  video.currentTime = 15;
  step(100);
  step(700);
  assert.equal(calls.length, 2);
  assert.equal(video.currentTime, 60);
});

test('播放器吞掉命令时只允许一次同源原生重试，成功前不报喜', () => {
  const { step, calls, video, engine, messages } = fixture();
  step();
  step(600);
  assert.deepEqual(messages, []);
  assert.equal(video.currentTime, 11);
  step(100);
  assert.equal(video.currentTime, 60);
  assert.equal(engine.active, null);
  assert.equal(messages.length, 1);
  video.currentTime = 12;
  step(1000);
  assert.equal(video.currentTime, 12);
  assert.deepEqual(calls, [['seek', 60]]);
});

test('换源、换路由、禁用、切换动作、设置变化和用户拖动均撤销未完成的动作', () => {
  for (const change of [
    (f) => f.invalidate(), (f) => f.engine.cancel(), (f) => { f.video.currentSrc = 'new'; },
    (f) => { f.settings.autoSkipEd = false; }, (f) => { f.settings.edAction = 'next'; },
    (f) => { f.settings.enabled = false; }, (f) => { f.seg.to = 75; },
    (f) => { f.video.currentTime = 35; f.engine.onSeeking(f.video); },
    (f) => { f.video.currentTime = 20; }, (f) => { f.video.paused = true; },
  ]) {
    const f = fixture({ type: 'ed' });
    f.step();
    change(f);
    const t = f.video.currentTime;
    f.step(800);
    assert.equal(f.video.currentTime, t);
    assert.equal(f.engine.active, null);
    assert.equal(f.messages.length, 0);
  }
});

test('没有桥接时原生操作，暂停和未加载时不触发自动动作', () => {
  const f = fixture({ via: 'none' });
  for (const [property, value] of [['paused', true], ['ended', true], ['readyState', 0], ['seeking', true], ['duration', Infinity]]) {
    const old = f.video[property];
    f.video[property] = value;
    f.step();
    f.video[property] = old;
  }
  f.step(0, true);
  assert.deepEqual(f.calls, []);
  f.step();
  assert.equal(f.video.currentTime, 60);
});

test('等待 seek 完成时不重复提交，超时允许手动重试', () => {
  const f = fixture();
  f.step();
  f.video.seeking = true;
  f.step(900);
  assert.equal(f.video.currentTime, 11);
  f.step(1700);
  assert.match(f.messages[0], /未确认/);
  f.video.seeking = false;
  f.step();
  assert.equal(f.calls.length, 1);
  f.engine.start(f.video, f.seg);
  f.video.currentTime = 60;
  f.step();
  assert.equal(f.calls.length, 2);
  assert.equal(f.engine.active, null);
});

test('失败的切集不连点，退出片尾后可重新进入', () => {
  for (const via of ['none', 'button', 'player']) {
    const f = fixture({ type: 'ed', edAction: 'next', via });
    f.step();
    f.step(4500);
    f.step(4100);
    assert.equal(f.calls.length, 1);
    assert.equal(f.messages.length, 1);
    assert.doesNotMatch(f.messages[0], /已切到/);
    f.video.currentTime = 0;
    f.step();
    f.video.currentTime = 12;
    f.step();
    assert.equal(f.calls.length, 2);
  }
});

test('延迟按片段内播放进度计算，建议永不自动跳', () => {
  const f = fixture();
  f.settings.delaySec = 5;
  f.step(8000);
  assert.equal(f.calls.length, 0);
  f.video.currentTime = 15;
  f.step();
  assert.equal(f.calls.length, 1);
  const g = fixture({ src: 'suggestion' });
  g.step(5000);
  assert.equal(g.calls.length, 0);
  g.engine.start(g.video, g.seg);
  assert.equal(g.calls.length, 1);
});

test('自动跳转确认后可撤销一次，回到发起时的精确位置，随后仍可手动跳过', () => {
  const f = fixture({ via: 'none' });
  f.video.currentTime = 14.125;
  f.step();
  f.step(7900);
  assert.ok(f.engine.undo(f.video));
  assert.equal(f.video.currentTime, 14.125);
  f.step();
  assert.equal(f.engine.undo(f.video), false);
  assert.deepEqual(f.calls, [['seek', 60], ['seek', 14.125]]);
  f.engine.start(f.video, f.seg);
  assert.equal(f.video.currentTime, 60);
  assert.equal(f.engine.undo(f.video), false);
});

test('超时、用户拖动、切源、切集或禁用提示后，撤销不能修改进度', () => {
  for (const invalidate of [
    (f) => f.step(8000), (f) => f.invalidate(), (f) => f.engine.reset(), (f) => f.engine.cancel(),
    (f) => { f.video.currentSrc = 'new'; }, (f) => { f.video.seeking = true; },
    (f) => { f.video.currentTime = 77; f.engine.onSeeking(f.video); },
    (f) => { f.settings.showToast = false; f.step(); },
  ]) {
    const f = fixture({ via: 'none', type: 'ed' });
    f.step();
    assert.equal(f.engine.canUndo(f.video), true);
    invalidate(f);
    const time = f.video.currentTime;
    assert.equal(f.engine.undo(f.video), false);
    assert.equal(f.video.currentTime, time);
    assert.deepEqual(f.calls, [['seek', 60]]);
  }
});

test('播放器未确认、暂停和切下一集不显示撤销', () => {
  for (const edAction of ['jump', 'pause', 'next']) {
    const f = fixture({ type: 'ed', edAction });
    f.step();
    if (edAction === 'pause') f.video.paused = true;
    f.step();
    assert.equal(f.engine.undo(f.video), false);
  }
});

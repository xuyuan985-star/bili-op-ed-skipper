import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEndingPreview, loadPreview } from '../lib/preview.js';

const media = { id: 'BV1AbcdEFghi', cid: 4567, duration: 1200 };
const path = '//bimp.hdslb.com/videoshotpvhdboss/4567_ab12cd-0001.jpg';
const metadata = () => ({
  image: [path], index: [0, 0, 5, 10, 16, 22, 28],
  img_x_len: 10, img_y_len: 10, img_x_size: 480, img_y_size: 270,
});

// 模拟 JPEG 尺寸头，解码与采样均由本地桩替代，无实际图像或网络。
function header(w = 4800, h = 2700) {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc2, 0, 11,
    8, h >> 8, h, w >> 8, w, 1, 1, 0x11, 0, 0xff, 0xd9]);
}

function fixture(t) {
  const f = {
    data: metadata(), calls: [], tiles: [], bitmap: { width: 4800, height: 2700, close() { f.closed++; } },
    closed: 0, decodes: 0, sheet: () => new Response(header()),
    meta: () => Response.json({ code: 0, data: f.data }),
    hash: () => f.tiles.length, ctx: {},
  };
  for (const [name, value] of Object.entries({
    OffscreenCanvas: class {
      constructor(w, h) { f.size = [w, h]; }
      getContext(type) { return type === '2d' ? f.ctx : null; }
    },
    createImageBitmap: async (blob) => {
      f.decodes++;
      f.type = blob.type;
      return f.bitmap;
    },
    BiliOpedSampler: { previewHash(bitmap, ctx, ...tile) {
      assert.equal(bitmap, f.bitmap);
      assert.equal(ctx, f.ctx);
      f.tiles.push(tile);
      return f.hash();
    } },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    f.calls.push({ url: String(url), options });
    return String(url).startsWith('https://api.bilibili.com/') ? f.meta() : f.sheet();
  });
  return f;
}

test('以 index[1] 对应第一格，只请求当前 CID 的首张图集，匿名且不跟随重定向', async t => {
  const f = fixture(t);
  f.data.image.push('//bimp.hdslb.com/videoshotpvhdboss/4567_ab12cd-0002.jpg');
  f.data.index = [0, ...Array.from({ length: 117 }, (_, i) => 2 * i)];
  const { ok, frames } = await loadPreview(media);
  assert.equal(ok, true);
  assert.equal(frames.length, 100);
  assert.deepEqual(frames.at(0), [0, 1]);
  assert.deepEqual(frames.at(-1), [198, 100]);
  assert.deepEqual(f.tiles[10], [0, 270, 480, 270]);
  assert.deepEqual(f.tiles[99], [4320, 2430, 480, 270]);
  assert.deepEqual(f.size, [32, 16]);
  assert.equal(f.type, 'image/jpeg');
  assert.equal(f.closed, 1);
  assert.deepEqual(f.calls.map(c => c.url), [
    'https://api.bilibili.com/x/player/videoshot?bvid=BV1AbcdEFghi&cid=4567&index=1', 'https:' + path,
  ]);
  for (const { options } of f.calls) {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.signal, f.calls[0].options.signal);
  }
});

test('av 按 aid 查询，旧图集过滤无效指纹并截断至前 300 秒', async t => {
  const f = fixture(t);
  f.data = { ...metadata(), image: ['https://i0.hdslb.com/bfs/videoshot/4567.jpg'], aid: 199, cid: '4567',
    img_x_size: 160, img_y_size: 90, index: [0, 0, 5, 10, 16, 22, 28, 300, 311] };
  f.sheet = () => new Response(header(1600, 900));
  Object.assign(f.bitmap, { width: 1600, height: 900 });
  f.hash = () => [0, null, 0xffffffff, -1, 2 ** 32, NaN, 8, 9][f.tiles.length - 1];
  assert.deepEqual(await loadPreview({ ...media, id: 'av199' }),
    { ok: true, frames: [[0, 0], [10, 0xffffffff], [300, 8]] });
  assert.match(f.calls[0].url, /\?aid=199&cid=4567&index=1$/);
  assert.equal(f.calls[1].url, f.data.image[0]);
  assert.equal(f.tiles.length, 7);
  assert.equal(f.closed, 1);
});

test('不合法投稿、分 P 和不支持的运行环境不联网', async t => {
  const f = fixture(t);
  for (const patch of [{ id: 'av0' }, { id: 'BVx?cid=123' }, { cid: 0 }, { cid: '01' }, { cid: ['4567'] },
    { cid: true }, { cid: 1.5 }, { duration: 59.99 }, { duration: Infinity }, { duration: '120' }]) {
    assert.deepEqual(await loadPreview({ ...media, ...patch }), { ok: false });
  }
  globalThis.createImageBitmap = undefined;
  assert.deepEqual(await loadPreview(media), { ok: false });
  assert.equal(f.calls.length, 0);
});

test('拒绝错误主机、路径、CID、时间索引和网格，绝不请求相应图片', async t => {
  const f = fixture(t);
  f.sheet = () => { throw new Error('unexpected image request'); };
  const paths = ['http:' + path, path + '?token=x', path + '#evil', path.replace('4567', '987'),
    path.replace('0001', '0002'), path.replace('hdslb.com', 'hdslb.com.invalid'),
    path.replace('bimp', 'i0'), '//i0.hdslb.com/bfs/videoshot/4568.jpg', '//x@i0.hdslb.com/bfs/videoshot/4567.jpg'];
  const indices = [null, [], [0, 0], [1, 0, 5], [0, 1, 5], [0, 0, -1], [0, 0, 5, 5], [0, 0, 9, 5],
    [0, 0, '5'], [0, 0, 2.5], [0, 0, 1201], [0, ...Array.from({ length: 101 }, (_, i) => i)]];
  for (const patch of [...paths.map(url => ({ image: [url] })), ...indices.map(index => ({ index })),
    { cid: 2 }, { cid: [4567] }, { bvid: 'BVother' }, { img_x_size: 481 }, { img_y_size: -1 }, { img_y_len: 11 }, { img_x_len: 1.5 }]) {
    f.data = { ...metadata(), ...patch };
    assert.deepEqual(await loadPreview(media), { ok: false });
  }
  assert.ok(f.calls.every(c => c.url.startsWith('https://api.bilibili.com/')));
});

test('超长响应、错误 JPEG 尺寸和损坏标头在解码前停止', async t => {
  const f = fixture(t);
  for (const payload of [header(4801), header(4800, 2699), header(65000, 65000),
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]), new Uint8Array(), '<html>']) {
    f.sheet = () => new Response(payload);
    assert.deepEqual(await loadPreview(media), { ok: false });
  }
  f.sheet = () => new Response(header(), { headers: { 'content-length': '3000000' } });
  assert.deepEqual(await loadPreview(media), { ok: false });
  let cancelled = 0;
  f.sheet = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(header());
      controller.enqueue(new Uint8Array(2560 * 1024));
    },
    cancel() { cancelled++; },
  }));
  assert.deepEqual(await loadPreview(media), { ok: false });
  assert.equal(cancelled, 1);
  const total = f.calls.length;
  f.meta = () => new Response(' '.repeat(65536) + JSON.stringify({ code: 0, data: f.data }));
  assert.deepEqual(await loadPreview(media), { ok: false });
  assert.equal(f.calls.length, total + 1);
  assert.equal(f.decodes, 0);
});

test('离线、解码后尺寸不符、画布失败或缺少有效帧都静默降级且释放资源', async t => {
  const f = fixture(t);
  f.bitmap.width = 1;
  assert.deepEqual(await loadPreview(media), { ok: false });
  f.bitmap.width = 4800;
  f.hash = () => { throw Error('canvas'); };
  assert.deepEqual(await loadPreview(media), { ok: false });
  f.hash = () => null;
  assert.deepEqual(await loadPreview(media), { ok: false });
  assert.equal(f.closed, 3);
  f.meta = () => { throw Error('network'); };
  assert.deepEqual(await loadPreview(media), { ok: false });
});

test('共享六秒预算，解码超时后即使位图迟到也释放且不采样', async t => {
  const f = fixture(t);
  let expire, finish;
  const started = new Promise(resolve => {
    globalThis.createImageBitmap = () => new Promise(done => {
      finish = done;
      resolve();
    });
  });
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    assert.equal(ms, 6000);
    expire = fn;
  });
  const request = loadPreview(media);
  await started;
  expire();
  assert.deepEqual(await request, { ok: false });
  assert.ok(f.calls[0].options.signal.aborted);
  finish(f.bitmap);
  await Promise.resolve();
  assert.equal(f.closed, 1);
  assert.equal(f.tiles.length, 0);
});

const tailMedia = { ...media, duration: 1647 };

function endingFixture(t, count = 330) {
  const f = fixture(t);
  f.data.index = [0, ...Array.from({ length: count }, (_, i) => 5 * i)];
  f.data.image = [1, 2, 3, 4].map(n => path.replace('0001.jpg', '000' + n + '.jpg'));
  f.sheet = () => {
    const last = f.calls.at(-1).url.endsWith('-0004.jpg');
    f.bitmap.height = last ? Math.ceil((count - 300) / 10) * 270 : 2700;
    return new Response(header(4800, f.bitmap.height));
  };
  return f;
}

test('只有开头 28 秒的索引不为片尾重复下载同一张图', async t => {
  const f = fixture(t);
  const tail = await loadEndingPreview({ ...media, duration: 120 }, new AbortController().signal, 7);
  assert.equal(tail.ok, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.decodes, 0);
});

test('330 帧片尾先读第四张图，按需补读第三张并保持最近 510 秒的全片时间轴', async t => {
  const f = endingFixture(t);
  const first = new AbortController(), next = new AbortController();
  const tail = await loadEndingPreview(tailMedia, first.signal);
  assert.equal(tail.ok, true);
  assert.equal(tail.frames.length, 30);
  assert.deepEqual(tail.frames[0], [1500, 1]);
  assert.deepEqual(tail.frames.at(-1), [1645, 30]);
  assert.deepEqual(f.tiles[0], [0, 0, 480, 270]);
  assert.deepEqual(f.tiles[29], [4320, 540, 480, 270]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.closed, 1);

  const original = structuredClone(tail.frames);
  const frames = await tail.extend(next.signal);
  assert.deepEqual(tail.frames, original, '不能修改其他标签页仍在比对的末图');
  assert.deepEqual(f.calls.map(c => c.url), [
    'https://api.bilibili.com/x/player/videoshot?bvid=BV1AbcdEFghi&cid=4567&index=1',
    'https:' + f.data.image[3], 'https:' + f.data.image[2],
  ]);
  for (const [i, { options }] of f.calls.entries()) {
    assert.equal(options.signal, i < 2 ? first.signal : next.signal);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
  }
  assert.deepEqual(frames.map(([time]) => time), Array.from({ length: 102 }, (_, i) => 1140 + i * 5));
  assert.deepEqual(frames.slice(71, 73), [[1495, 102], [1500, 1]]);
  assert.deepEqual(f.tiles[30], [3840, 540, 480, 270]);
  assert.equal(f.closed, 2);
});

test('片尾元数据断线时在同一超时预算内恢复，HTTP 拒绝则不重试', async t => {
  const f = endingFixture(t);
  const meta = f.meta;
  const { signal } = new AbortController();
  let attempts = 0;
  f.meta = () => {
    if (!attempts++) throw new TypeError('network');
    return meta();
  };
  const tail = await loadEndingPreview(tailMedia, signal);
  assert.ok(tail.ok);
  assert.equal(attempts, 2);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every(c => c.options.signal === signal));

  f.meta = () => new Response(null, { status: 403 });
  await assert.rejects(loadEndingPreview(tailMedia, signal));
  assert.equal(f.calls.length, 4);
});

test('末行未填满时只采样索引覆盖的格子，末帧无信息仍保留其时间', async t => {
  const f = endingFixture(t, 321);
  f.hash = () => f.tiles.length === 21 ? null : f.tiles.length;
  const tail = await loadEndingPreview({ ...media, duration: 1602 }, new AbortController().signal);
  assert.equal(tail.frames.length, 21);
  assert.deepEqual(tail.frames.at(-1), [1600, null]);
  assert.deepEqual(f.tiles.at(-1), [0, 540, 480, 270]);
  assert.equal(f.tiles.length, 21);
  assert.equal(f.closed, 1);
  f.sheet = () => new Response(header(4800, 540));
  await assert.rejects(loadEndingPreview({ ...media, duration: 1602 }, new AbortController().signal));
  assert.equal(f.decodes, 1, '少了最后一行，在解码前拒绝');
});

test('只核验即将读取的图集，末图和按需读取的前一张都必须匹配 CID 与图号', async t => {
  const f = endingFixture(t);
  const signal = new AbortController().signal;
  const [, , third, fourth] = f.data.image;
  f.data.image[0] = f.data.image[1] = 'unused';
  for (const url of [third, fourth.replace('4567', '7654'), '//i0.hdslb.com/bfs/videoshot/4567.jpg']) {
    f.data.image[3] = url;
    await assert.rejects(loadEndingPreview(tailMedia, signal));
  }
  assert.equal(f.calls.length, 3);
  assert.equal(f.decodes, 0);
  f.data.image[3] = fourth;
  for (const url of [fourth, third.replace('4567', '7654')]) {
    f.data.image[2] = url;
    const tail = await loadEndingPreview(tailMedia, signal);
    const before = f.calls.length;
    await assert.rejects(tail.extend(signal));
    assert.equal(f.calls.length, before);
  }
  assert.equal(f.closed, 2);
});

test('末图已经覆盖最近 510 秒时不再向前请求，窗口起点恰好命中也保留', async t => {
  const f = endingFixture(t);
  f.data.index = [0, ...Array.from({ length: 330 }, (_, i) => i * 17)];
  const tail = await loadEndingPreview({ ...media, duration: 5610 }, new AbortController().signal);
  assert.deepEqual(tail.frames[0], [5100, 1]);
  assert.equal(tail.frames.length, 30);
  assert.equal(tail.extend, undefined);
  assert.equal(f.calls.length, 2);
});

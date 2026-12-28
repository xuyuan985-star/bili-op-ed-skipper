// 片头读取首张预览图集，片尾从最后一张向前核对。两条路径共用相同的 CID、域名与尺寸校验。
import '../content/sampler.js';

const API = 'https://api.bilibili.com/x/player/videoshot?';
const MAX_BYTES = 2560 * 1024;
const TIMEOUT_MS = 6000;

function requireValid(ok) {
  if (!ok) throw new Error('预览图不可用');
}

async function readBytes(url, signal, limit, retry = false) {
  const options = { signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' };
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    // 仅片尾的临时网络中断可在原超时预算内再试一次。HTTP 拒绝、校验和解码失败不重试。
    if (!retry || signal.aborted || !(error instanceof TypeError)) throw error;
    await new Promise(resolve => setTimeout(resolve, 400));
    requireValid(!signal.aborted);
    response = await fetch(url, options);
  }
  requireValid(response.ok && !response.redirected && Number(response.headers.get('content-length')) <= limit);
  const reader = response.body.getReader();
  let size = 0;
  const bytes = new Uint8Array(limit);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireValid(size <= limit && !signal.aborted);
      bytes.set(value, size - value.byteLength);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return bytes.subarray(0, size);
}

// 先验证 JPEG 帧头再分配位图，避免小文件声明过大的像素数量。
function jpegSize(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireValid(view.getUint16(0) === 0xffd8);
  for (let pos = 2; pos < bytes.length;) {
    requireValid(bytes[pos++] === 0xff);
    while (bytes[pos] === 0xff) pos++;
    const marker = bytes[pos++];
    const length = view.getUint16(pos);
    requireValid(length >= 2 && pos + length <= bytes.length && marker !== 0xda && marker !== 0xd9);
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      requireValid(length >= 11 && bytes[pos + 2] === 8);
      return { width: view.getUint16(pos + 5), height: view.getUint16(pos + 3) };
    }
    pos += length;
  }
  throw new Error('缺少 JPEG 尺寸');
}

function sheetUrl(path, cid, number) {
  requireValid(typeof path === 'string' && path.length < 256);
  const match = /^(?:https:)?\/\/(?:bimp\.hdslb\.com\/videoshotpvhdboss\/([1-9]\d*)_[a-zA-Z0-9]+-(\d{4})|i0\.hdslb\.com\/bfs\/videoshot\/([1-9]\d*))\.jpg$/.exec(path);
  requireValid(match && (match[1] || match[3]) === cid && Number(match[2] || 1) === number);
  return path.startsWith('//') ? 'https:' + path : path;
}

async function readPreview({ id, cid, duration }, signal, tail = false, maxGap = Infinity) {
  requireValid(typeof id === 'string' && /^(?:BV[0-9a-z]{1,32}|av[1-9]\d{0,19})$/i.test(id));
  requireValid((typeof cid === 'string' || Number.isSafeInteger(cid)) && /^[1-9]\d{0,19}$/.test(cid));
  requireValid(Number.isFinite(duration) && duration >= 60);
  const video = /^av/i.test(id) ? { aid: id.slice(2) } : { bvid: 'BV' + id.slice(2) };
  const params = new URLSearchParams({ ...video, cid, index: '1' });
  const metadata = await readBytes(API + params, signal, 64 * 1024, tail);
  const { code, data } = JSON.parse(new TextDecoder().decode(metadata));
  requireValid(code === 0 && data && Array.isArray(data.image));
  for (const [key, value] of Object.entries({ ...video, cid })) {
    if (data[key] == null) continue;
    requireValid((typeof data[key] === 'string' || Number.isSafeInteger(data[key])) && String(data[key]) === String(value));
  }
  const { img_x_len: cols, img_y_len: rows, img_x_size: w, img_y_size: h, index } = data;
  requireValid([cols, rows, w, h].every(v => Number.isInteger(v) && v > 0));
  requireValid(cols <= 10 && rows <= 10 && w <= 480 && h <= 270);
  // 第 0 项是占位值，首张缩略图对应第 1 项。缺少可靠时间映射时不猜测。
  requireValid(Array.isArray(index) && index.length >= 3 && index[0] === 0 && index[1] === 0);
  const times = index.slice(1);
  requireValid(times.every((time, i) => Number.isInteger(time) && time <= Math.ceil(duration) &&
    (i === 0 || time > times[i - 1])));
  requireValid(times.length <= cols * rows * data.image.length);
  // 片头索引可能只覆盖最前面几十秒。确认够得着结尾再下载片尾图，避免重复读首图。
  if (tail && duration - times.findLast(time => time < duration) > maxGap) return { ok: false };
  const capacity = cols * rows;
  const last = Math.floor((times.length - 1) / capacity);
  const urls = data.image;
  const read = async (sheet, requestSignal) => {
    const frames = [];
    const path = sheetUrl(urls[sheet], String(cid), sheet + 1);
    const bytes = await readBytes(path, requestSignal, MAX_BYTES, tail);
    const { width, height } = jpegSize(bytes);
    const start = sheet * capacity;
    const count = Math.min(times.length - start, capacity);
    requireValid(width === cols * w && height % h === 0 && height <= rows * h && height >= Math.ceil(count / cols) * h);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      requireValid(!requestSignal.aborted && bitmap.width === width && bitmap.height === height);
      const ctx = new OffscreenCanvas(32, 16).getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingQuality = 'high';
      for (let i = 0; i < count; i++) {
        const time = times[start + i];
        if (time >= duration || (tail ? duration - time > 510 : time > 300)) continue;
        const x = i % cols * w, y = Math.floor(i / cols) * h;
        const hash = globalThis.BiliOpedSampler.previewHash(bitmap, ctx, x, y, w, h);
        if (Number.isInteger(hash) && hash >= 0 && hash <= 0xffffffff) frames.push([time, hash]);
        else if (tail) frames.push([time, null]);
      }
      return frames;
    } finally {
      bitmap.close();
    }
  };
  const frames = await read(tail ? last : 0, signal);
  if (!frames.length) return { ok: false };
  // 先核对最后一张图集。若整张都一致，再按需补读上一张，寻找由不同转为相同的边界。
  if (tail && last > 0 && duration - times[last * capacity] < 510) {
    return { ok: true, frames, extend: async (nextSignal) => {
      const earlier = await read(last - 1, nextSignal);
      return earlier.concat(frames);
    } };
  }
  return { ok: true, frames };
}

export async function loadEndingPreview(media, signal, maxGap) {
  return readPreview(media, signal, true, maxGap);
}

export async function loadPreview(media) {
  if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function' ||
      typeof globalThis.BiliOpedSampler?.previewHash !== 'function') return { ok: false };
  const controller = new AbortController();
  let timer;
  const expired = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false });
    }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([readPreview(media, controller.signal), expired]);
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

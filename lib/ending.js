// 同投稿片尾。只比对公开进度条缩略图，独立于本地音画学习库。
import { loadEndingPreview } from './preview.js';
import './fingerprint.js';

const { distance } = globalThis.BiliOpedFingerprint;
const LOOKBACK = 480;
const MAX_GAP = 7;
const TTL = 10 * 60 * 1000;
const cache = new Map();
const NETWORK_ERROR = Symbol('network');

// 至少三轮、每轮不超过一分钟，且从起点就在重复才算循环背景。
// 按时间找上一轮的画面，避免中途一格纯色让后续采样整体错位。
function isLoop(matches) {
  const first = matches.at(-1);
  const hashes = new Map(matches.map(row => [row.time, row.hash]));
  for (let period = 2; period <= 60; period++) {
    const repeat = hashes.get(first.time + period) ?? hashes.get(first.time + 2 * period);
    if (repeat == null || distance(first.hash, repeat) > 3) continue;
    let hits = 0, count = 0;
    for (const { time, hash } of matches) {
      if (time - period < first.time) break;
      const prior = hashes.get(time - period);
      if (prior != null && distance(hash, prior) <= 3) hits++;
      count++;
    }
    if (count * 3 >= matches.length * 2 && hits >= count * 0.9) return true;
  }
  return false;
}

// 从结尾向前逐格核对，要求片尾之前确有不同画面。对不齐的时间格不算命中。
// 只能由连续匹配确定起点，绝不跳过末尾不同的预告、彩蛋或正文。
function comparePair(current, peer) {
  const rows = current.frames;
  const ref = peer.frames;
  let j = ref.length - 1;
  let next = current.duration, peerNext = peer.duration;
  const matches = [];
  let distinctBefore = 0, gap = false, blanks = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const [time, hash] = rows[i];
    // 即使第一格正文已经不同，仍须逐格检查到第二格。参考图到头时可补读。
    if (next - time > MAX_GAP) return null;
    next = time;
    const target = time + peer.duration - current.duration;
    while (j > 0 && Math.abs(ref[j - 1][0] - target) < Math.abs(ref[j][0] - target)) j--;
    if (!ref.length || j < 0 || Math.abs(ref[j][0] - target) > 1.25) {
      if (target < ref[0]?.[0]) break;
      return null;
    }
    const [peerTime, other] = ref[j--];
    if (peerNext - peerTime > MAX_GAP) return null;
    peerNext = peerTime;
    // 两集同一时刻都淡入纯色，允许跨过一格。不能当作证据，也不能越过未知的结尾。
    if (hash == null || other == null) {
      if (hash !== other || gap || ++blanks > 1 || !matches.length || distinctBefore) return null;
      gap = true;
      continue;
    }
    const error = distance(hash, other);
    if (gap && error > 5) return null;
    gap = false;
    if (error > 5 || distinctBefore) {
      if (!matches.length || error < 8) return null;
      if (++distinctBefore === 2) break;
      continue;
    }
    matches.push({ time, hash, error });
  }
  if (!matches.length) return null;
  let from = matches.at(-1).time;
  // 固定布景上的讲解即使画面相近，也不应借后面的动态片尾提前跳过。
  // 若开头持续稳定，等到实际换镜再起跳。
  if (distinctBefore >= 2) {
    const first = matches.at(-1);
    const cut = matches.findLast(row => distance(first.hash, row.hash) >= 8);
    if (!cut) return null;
    if (cut.time - first.time > 20) {
      from = cut.time;
      while (matches.at(-1).time < from) matches.pop();
    }
  }
  const length = current.duration - from;
  const limit = Math.min(LOOKBACK, current.duration / 4, peer.duration / 4);
  if (length > limit) return null;
  if (distinctBefore < 2) return { more: true };
  if (matches.length < 6 || length < 18) return null;
  // 即使匹配到节目固定机位，也须有多幅可区分的画面、明显变化和严格的平均位差。
  const scenes = [];
  let changes = 0, errors = 0;
  for (const [i, { hash, error }] of matches.entries()) {
    errors += error;
    if (i && distance(hash, matches[i - 1].hash) >= 8) changes++;
    if (scenes.length < 8 && scenes.every(other => distance(hash, other) >= 7)) scenes.push(hash);
  }
  const long = length > 180;
  if (changes < (long ? 8 : 3) || scenes.length < (long ? 7 : 4) ||
      errors > matches.length * (long ? 1.5 : 2.5) || isLoop(matches)) return null;
  return { from, count: matches.length };
}

// 仅当末尾两格都有效、按倒计时能对齐且画面均明显不同，才否决来自这个分 P 的片尾外推。
function differentTail(current, peer) {
  for (const i of [1, 2]) {
    const a = current.frames.at(-i), b = peer.frames.at(-i);
    if (a?.[1] == null || b?.[1] == null) return false;
    const left = current.duration - a[0], other = peer.duration - b[0];
    if (Math.max(left, other) > i * MAX_GAP || Math.abs(left - other) > 1.25 ||
        distance(a[1], b[1]) < 10) return false;
  }
  return true;
}

export function compareEndings(current, peers) {
  const seen = new Set([String(current.cid)]);
  const matches = [];
  for (const peer of peers) {
    if (!peer || seen.has(String(peer.cid))) continue;
    seen.add(String(peer.cid));
    const pair = comparePair(current, peer);
    if (pair?.count) matches.push(pair);
  }
  if (!matches.length) return null;
  const starts = matches.map(m => m.from);
  if (Math.max(...starts) - Math.min(...starts) > MAX_GAP) return null;
  // 索引精度为秒。采用较晚的共同起点，再保留一秒余量。
  const from = Math.max(...starts) + 1;
  return { type: 'ed', from, to: current.duration, votes: matches.length };
}

// 仅缓存已解码的时间格与指纹，不保存图片。连续切 P 时复用同一份结果。
function fetchSheet(id, part, extend = false, force = false) {
  const key = [id, part.cid, part.duration].join(':');
  const previous = cache.get(key);
  if (!force && previous?.until > Date.now() && (!extend || previous.extended)) return previous.task;
  const entry = { until: Date.now() + TTL, extended: extend };
  entry.task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    let failure = null;
    try {
      if (extend) {
        const prior = await previous?.task;
        if (!prior?.extend) return prior;
        const frames = await prior.extend(controller.signal);
        return { ...part, frames };
      }
      const data = await loadEndingPreview({ id, ...part }, controller.signal, MAX_GAP);
      if (data.ok) return { ...part, frames: data.frames, extend: data.extend };
    } catch (error) {
      if (controller.signal.aborted || error instanceof TypeError) failure = NETWORK_ERROR;
    } finally { clearTimeout(timer); }
    if (cache.get(key) === entry) cache.delete(key);
    return failure;
  })();
  cache.set(key, entry);
  if (cache.size > 12) cache.delete(cache.keys().next().value);
  return entry.task;
}

function validPart(p) {
  return p && (typeof p.cid === 'string' || Number.isSafeInteger(p.cid)) && /^[1-9]\d{0,19}$/.test(String(p.cid)) &&
    Number.isSafeInteger(p.page) && p.page > 0 && Number.isFinite(p.duration) && p.duration >= 60;
}

export async function loadEnding(media, force = false) {
  if (!validPart(media) || typeof media.id !== 'string' || !Array.isArray(media.peers) || !/^(BV[0-9a-z]{1,32}|av[1-9]\d{0,19})$/i.test(media.id)) {
    return { ok: false };
  }
  const { id, page, cid, duration } = media;
  const cids = new Set([String(cid)]), pages = new Set([page]);
  const parts = [{ cid: String(cid), page, duration }];
  for (const p of media.peers.slice(0, 3)) {
    if (!validPart(p) || cids.has(String(p.cid)) || pages.has(p.page)) continue;
    cids.add(String(p.cid));
    pages.add(p.page);
    parts.push({ cid: String(p.cid), page: p.page, duration: p.duration });
  }
  if (parts.length < 2) return { ok: false };
  let retryable = false;
  const read = async (part, extend = false) => {
    const data = await fetchSheet(id, part, extend, force && !extend);
    if (data !== NETWORK_ERROR) return data;
    retryable = true;
    return null;
  };
  let [current, ...peers] = await Promise.all(parts.slice(0, 3).map(p => read(p)));
  if (!current) return { ok: false, retryable };
  const checked = [];
  let unavailable = false;
  // 参考分 P 可能直到补读前一张图集才出现分歧或网络错误，按最终有效票数决定是否取第三份。
  for (let round = 0; round < 2; round++) {
    const more = peers.filter(p => p && comparePair(current, p)?.more);
    if (more.length) {
      const extra = await Promise.all([current, ...more].map(p => read(p, true)));
      current = extra[0];
      if (!current) return { ok: false, retryable };
      peers = peers.filter(p => !more.includes(p)).concat(extra.slice(1));
    }
    unavailable ||= peers.some(p => !p);
    checked.push(...peers.filter(Boolean));
    if (round || !parts[3] || checked.filter(p => comparePair(current, p)?.count).length >= 2) break;
    peers = [await read(parts[3])];
  }
  const segment = compareEndings(current, checked);
  const differentTails = checked.filter(p => differentTail(current, p)).map(p => p.cid);
  return { ok: !!segment || !unavailable, segment, differentTails, retryable: retryable && (!segment || segment.votes < 2) };
}

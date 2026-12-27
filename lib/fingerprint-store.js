// 只在后台服务工作线程使用。索引不含样本，追加时只读写对应 cid 的一条记录。
const PREFIX = 'fpClip:';
// 1.5.0 的分岔判断有时把主持人或授课镜头并入片头。保留观测值，旧边界需要重新验证。
const BOUNDARY_VERSION = 2;
function forMatching({ boundaryVersion, ...clip }) {
  if (boundaryVersion !== BOUNDARY_VERSION) clip.learned = [];
  return clip;
}

const MAX_CLIPS = 40;
const MAX_GROUP = 6;
const TTL = 30 * 24 * 60 * 60 * 1000;
const writers = new Map();
let tail = Promise.resolve();

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function idString(value) {
  const valid = typeof value === 'number' ? Number.isSafeInteger(value) && value > 0
    : typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
  requireValue(valid, '分 P 标识无效');
  return String(value);
}

function validGroup(group) {
  if (typeof group !== 'string') return false;
  return /^(?:video|collection):[1-9]\d{0,19}$/.test(group) ||
    /^post:(?:BV[a-zA-Z0-9]{1,32}|av[1-9]\d{0,19})$/.test(group) ||
    (/^custom:[\p{Script=Han}a-zA-Z0-9 _-]{1,32}$/u.test(group) && !!group.slice(7).trim());
}

function validHash(value) {
  return value === null || (Number.isInteger(value) && value >= 0 && value <= 0xffffffff);
}

function mergeClip(old, { group, cid, duration, key, rows = [], learned = [] }) {
  requireValue(typeof key === 'string' && /^v:(?:bv[a-z0-9]{1,32}|av[1-9]\d{0,19}):p[1-9]\d{0,15}$/i.test(key),
    '投稿标识无效');
  requireValue(Array.isArray(rows) && rows.length <= 1202 && Array.isArray(learned) && learned.length <= 2,
    '指纹记录格式无效');
  const samples = new Map();
  const segments = new Map();
  if (old?.group === group && old.cid === cid && old.duration === duration) {
    for (const row of old.rows) samples.set(row[0], row);
    for (const item of old.learned) segments.set(item.type, item);
  }
  const windowSec = Math.min(300, duration * 0.35);
  const endStart = Math.floor((duration - windowSec) * 2);
  for (const row of rows) {
    requireValue(Array.isArray(row) && row.length === 3, '指纹行格式无效');
    const [bin, audio, visual] = row;
    requireValue(Number.isSafeInteger(bin) && bin >= 0 && bin < Math.ceil(duration * 2) &&
      (bin < windowSec * 2 || bin >= endStart), '采样时间超出片头片尾窗口');
    requireValue(validHash(audio) && validHash(visual) && (audio !== null || visual !== null), '指纹数值无效');
    const last = samples.get(bin);
    samples.set(bin, [bin, audio ?? last?.[1] ?? null, visual ?? last?.[2] ?? null]);
  }
  for (const item of learned) {
    const { type, from, to, signal, peer } = item ?? {};
    requireValue(['op', 'ed'].includes(type) && Number.isFinite(from) && Number.isFinite(to) &&
      from >= 0 && to > from && to <= duration && ['audio', 'visual'].includes(signal), '已识别区间无效');
    const other = idString(peer);
    requireValue(other !== cid, '不能使用当前分 P 自己作为匹配证据');
    segments.set(type, { type, from, to, signal, peer: other });
  }
  return { group, cid, duration, key, rows: [...samples.values()].sort((a, b) => a[0] - b[0]),
    learned: [...segments.values()] };
}

function priority(a, b) {
  return b.learned - a.learned || b.coverage - a.coverage || b.count - a.count || b.at - a.at;
}

async function handle(msg, tabId) {
  const { action, group, duration } = msg;
  const local = chrome.storage.local;
  if (action === 'clear') {
    const data = await local.get(null);
    const keys = Object.keys(data).filter((key) => key.startsWith(PREFIX));
    // 先使旧标签页的待写入批次失效。storage.onChanged 会同步通知仍在播放的标签页。
    await local.set({ fpEpoch: (data.fpEpoch ?? 0) + 1, fpIndex: [] });
    writers.clear();
    if (keys.length) await local.remove(keys);
    return { ok: true };
  }

  requireValue(action === 'load' || action === 'save', '不支持的指纹操作');
  requireValue(validGroup(group), '指纹分组无效');
  requireValue(Number.isFinite(duration) && duration > 0 && duration < Number.MAX_SAFE_INTEGER / 2, '视频时长无效');
  const cid = idString(msg.cid);
  const key = PREFIX + cid;
  const now = Date.now();
  const data = await local.get(action === 'save' ? ['fpIndex', 'fpEpoch', key] : ['fpIndex', 'fpEpoch']);
  const { fpEpoch: epoch = 0, fpIndex: index = [] } = data;
  const fresh = index.filter((item) => now - item.at < TTL);
  let keep = fresh;
  const writes = {};

  if (action === 'save') {
    requireValue(msg.epoch === epoch, '指纹已清空，请重新加载分组');
    const old = fresh.some((item) => item.cid === cid) ? data[key] : null;
    const clip = mergeClip(old && forMatching(old), { ...msg, cid });
    if (clip.rows.length || clip.learned.length) {
      writes[key] = { ...clip, boundaryVersion: BOUNDARY_VERSION };
      const count = clip.rows.length;
      const coverage = Math.min(1, count / Math.min(1200, duration * 1.4));
      // 当前集始终保留。每个标签页约 4 秒写一次，短期内也保护其他仍在写的集，
      // 避免满组时两个标签页轮流淘汰对方。标签页标识仅保存在后台内存中。
      const current = { cid, group, at: now, count, coverage, learned: clip.learned.length };
      const active = new Set();
      for (const [tab, writer] of writers) {
        if (now - writer.at > 15000) writers.delete(tab);
        else if (tab !== tabId) active.add(writer.cid);
      }
      const others = fresh.filter((item) => item.cid !== cid)
        .sort((a, b) => Number(active.has(b.cid)) - Number(active.has(a.cid)) || priority(a, b));
      const counts = new Map([[group, 1]]);
      keep = [current];
      for (const item of others) {
        if (keep.length === MAX_CLIPS) break;
        const used = counts.get(item.group) || 0;
        if (used >= MAX_GROUP) continue;
        counts.set(item.group, used + 1);
        keep.push(item);
      }
    }
  }

  if (writes[key] || keep.length !== index.length) {
    const retained = new Set(keep.map((item) => item.cid));
    const removed = index.filter((item) => !retained.has(item.cid)).map((item) => PREFIX + item.cid);
    await local.set({ ...writes, fpIndex: keep });
    if (writes[key] && Number.isInteger(tabId)) writers.set(tabId, { cid, at: now });
    if (removed.length) await local.remove(removed);
  }
  if (action === 'save') return { ok: true };

  const keys = keep.filter((item) => item.group === group && item.cid !== cid)
    .sort(priority).map((item) => PREFIX + item.cid);
  const clips = keys.length ? await local.get(keys) : {};
  const history = keys.map((k) => clips[k]).filter((clip) => clip?.group === group && clip.cid !== cid).map(forMatching);
  return { ok: true, epoch, history };
}

// 所有标签页共享同一条队列，避免两个异步读改写覆盖彼此。一次异常不影响下一次请求。
export function fingerprintRequest(msg, tabId) {
  tail = tail.then(() => handle(msg, tabId)).catch((err) => ({ ok: false, error: String(err?.message || err) }));
  return tail;
}

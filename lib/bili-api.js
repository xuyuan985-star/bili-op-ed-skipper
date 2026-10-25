// lib/bili-api.js
// 只做一件事：给定当前播放资源，返回官方 OP/ED 区间。
//
// 已验证的数据来源（2026-10 实测）：
//   · 番剧 / 影视：GET https://api.bilibili.com/pgc/view/web/season?ep_id=xxx
//       → result.episodes[].skip = { op:{start,end}, ed:{start,end} }（秒，可为 0/0 表示无数据）
//   · 兜底：GET https://api.bilibili.com/pgc/player/web/playurl?ep_id=xxx&cid=xxx&qn=0&fnval=0
//       → result.clip_info_list = [{ start, end, clipType:'CLIP_TYPE_OP'|'CLIP_TYPE_ED', toastText }]
//   · 普通投稿：官方没有 OP/ED 数据（x/player/wbi/v2 的 view_points 只是「章节」），
//       所以 UGC 走手动标记 / 固定时长兜底。

const ORIGIN = 'https://api.bilibili.com';

const TTL_MS = 10 * 60 * 1000;
const cache = new Map(); // cacheKey -> { ts, data }

async function getJson(url) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { Accept: 'application/json, text/plain, */*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`响应不是 JSON：${text.slice(0, 60)}`);
  }
}

function seconds(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

/** skip 字段 → 区间数组；0/0 之类无效值直接丢掉 */
export function segmentsFromSkip(skip) {
  const out = [];
  if (!skip || typeof skip !== 'object') return out;
  for (const [type, key] of [['op', 'op'], ['ed', 'ed']]) {
    const node = skip[key];
    if (!node) continue;
    const from = seconds(node.start);
    const to = seconds(node.end);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    if (to <= from + 1) continue;
    out.push({ type, from, to });
  }
  return out;
}

/** clip_info_list → 区间数组 */
export function segmentsFromClipList(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const raw = String(item.clipType || '').toUpperCase();
    const type = raw.includes('_OP') ? 'op' : raw.includes('_ED') ? 'ed' : '';
    if (!type) continue;
    const from = seconds(item.start);
    const to = seconds(item.end);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    if (to <= from + 1) continue;
    out.push({ type, from, to, toast: item.toastText || '' });
  }
  return out;
}

/** 在任意响应结构里找 clip_info_list */
export function findClipList(root) {
  if (!root || typeof root !== 'object') return null;
  const seen = new WeakSet();
  const queue = [{ node: root, depth: 0 }];
  while (queue.length) {
    const { node, depth } = queue.shift();
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node.clip_info_list)) return node.clip_info_list;
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === 'object') queue.push({ node: value, depth: depth + 1 });
    }
  }
  return null;
}

function normalizeDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 番剧接口里 duration 可能是毫秒
  return n > 10000 ? Math.round(n / 1000) : Math.round(n);
}

function isBv(id) {
  return /^BV[0-9A-Za-z]+$/i.test(String(id || ''));
}

function isAv(id) {
  return /^av\d+$/i.test(String(id || ''));
}

/** 普通投稿：分 P 列表 → 当前 P 的 cid / aid / 时长 */
async function resolveVideo(media) {
  const page = Math.max(1, Number(media.page) || 1);
  const id = String(media.id || '').trim();
  const param = isAv(id) ? `aid=${encodeURIComponent(id.slice(2))}` : `bvid=${encodeURIComponent(id)}`;
  const json = await getJson(`${ORIGIN}/x/player/pagelist?${param}&jsonp=jsonp`);
  if (json && json.code !== 0) throw new Error(json.message || `code=${json.code}`);

  const pages = Array.isArray(json && json.data) ? json.data : [];
  if (!pages.length) return null;
  const target = pages[Math.min(page - 1, pages.length - 1)];

  return {
    kind: 'video',
    bvid: target.bvid || (isBv(id) ? id : ''),
    aid: target.aid || pages[0].aid || 0,
    cid: target.cid,
    page: target.page || page,
    pageCount: pages.length,
    duration: normalizeDuration(target.duration),
    title: target.part || '',
    seriesKey: '',
  };
}

/** 番剧 / 影视：season 接口 → 当前集（含官方 skip） */
async function resolveBangumi(media) {
  const id = String(media.id || '').trim();
  const type = media.type === 'ss' ? 'ss' : 'ep';
  const query = type === 'ss' ? `season_id=${encodeURIComponent(id)}` : `ep_id=${encodeURIComponent(id)}`;

  const json = await getJson(`${ORIGIN}/pgc/view/web/season?${query}`);
  if (json && json.code !== 0) throw new Error(json.message || `code=${json.code}`);

  const result = (json && json.result) || {};
  const episodes = [];
  if (Array.isArray(result.episodes)) episodes.push(...result.episodes);
  if (Array.isArray(result.sections)) {
    for (const section of result.sections) {
      if (section && Array.isArray(section.episodes)) episodes.push(...section.episodes);
    }
  }
  if (!episodes.length) return null;

  let target = null;
  if (type === 'ep') {
    target = episodes.find((e) => String(e.id) === id) || episodes[0];
  } else {
    const index = Math.max(0, (Number(media.page) || 1) - 1);
    target = episodes[index] || episodes[0];
  }
  if (!target) return null;

  const seasonId = result.season_id || '';
  return {
    kind: 'bangumi',
    bvid: target.bvid || '',
    aid: target.aid || 0,
    cid: target.cid,
    epId: target.id,
    seasonId,
    duration: normalizeDuration(target.duration),
    title: [target.title, target.long_title].filter(Boolean).join(' · '),
    episodeCount: episodes.length,
    skip: target.skip || null,
    seriesKey: seasonId ? `ss:${seasonId}` : '',
  };
}

/** 番剧兜底：playurl 里的 clip_info_list */
async function clipFallback(info) {
  if (!info.epId || !info.cid) return [];
  const urls = [
    `${ORIGIN}/pgc/player/web/playurl?ep_id=${info.epId}&cid=${info.cid}&qn=0&fnval=0&fourk=1`,
    `${ORIGIN}/pgc/player/web/v2/playurl?ep_id=${info.epId}&cid=${info.cid}&qn=0&fnval=0&fourk=1`,
  ];
  for (const url of urls) {
    try {
      const json = await getJson(url);
      const segments = segmentsFromClipList(findClipList(json));
      if (segments.length) return segments;
    } catch (err) {
      /* 换下一个接口 */
    }
  }
  return [];
}

/**
 * 主入口。
 * media = { kind: 'video'|'bangumi'|'cheese', id, type?, page? }
 * 返回 { ok, segments:[{type:'op'|'ed',from,to}], source, seriesKey, duration, title, ... }
 */
export async function fetchSkip(media) {
  if (!media || !media.kind) return { ok: false, error: '没有可识别的视频信息' };
  if (media.kind === 'cheese') {
    return { ok: true, kind: 'cheese', segments: [], source: 'none', seriesKey: '', hint: '课程页无官方分段，请用手动标记' };
  }
  if (media.kind !== 'video' && media.kind !== 'bangumi') {
    return { ok: false, error: '该页面暂不支持自动识别' };
  }

  const cacheKey = `${media.kind}:${media.type || ''}:${media.id}:${media.page || 1}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < TTL_MS) return { ...hit.data, cached: true };

  let info;
  try {
    info = media.kind === 'video' ? await resolveVideo(media) : await resolveBangumi(media);
  } catch (err) {
    return { ok: false, error: `解析播放信息失败：${(err && err.message) || err}` };
  }
  if (!info || !info.cid) return { ok: false, error: '未获取到 cid（页面结构可能变动）' };

  let segments = [];
  let source = 'none';
  let hint = '';

  if (media.kind === 'bangumi') {
    segments = segmentsFromSkip(info.skip);
    if (segments.length) source = 'official';
    if (!segments.length) {
      segments = await clipFallback(info);
      if (segments.length) source = 'official-clip';
    }
    if (!segments.length) hint = '这一集没有官方片头片尾数据，可手动标记后保存';
  } else {
    hint = '普通投稿没有官方片头片尾数据，可手动标记后保存，或在设置里用固定时长兜底';
  }

  const data = {
    ok: true,
    kind: info.kind,
    segments,
    source,
    hint,
    seriesKey: info.seriesKey || '',
    duration: info.duration || 0,
    title: info.title || '',
    bvid: info.bvid || '',
    cid: info.cid,
    epId: info.epId || 0,
    seasonId: info.seasonId || '',
  };

  cache.set(cacheKey, { ts: Date.now(), data });
  return data;
}

export function clearSkipCache() {
  cache.clear();
}

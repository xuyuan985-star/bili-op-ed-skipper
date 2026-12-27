// lib/bili-api.js — 定位官方分段和投稿元数据，按需匿名查询章节与合集。
const ORIGIN = 'https://api.bilibili.com';
const TTL_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 128;
const cache = new Map();
const pending = new Map();

async function getJson(path, params, { timeoutMs = 5000, credentials = 'include' } = {}) {
  const url = ORIGIN + path + '?' + new URLSearchParams(params);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      credentials,
      cache: 'no-store',
      headers: { Accept: 'application/json, text/plain, */*' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = JSON.parse(await res.text());
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('接口返回格式异常');
    if (json.code != null && json.code !== 0) throw new Error(json.message || `code=${json.code}`);
    return json;
  } catch (err) {
    if (controller.signal.aborted) throw new Error('请求超时');
    if (err instanceof SyntaxError) throw new Error('接口未返回有效 JSON');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function seconds(value) {
  if (typeof value === 'string' && !value.trim()) return NaN;
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function segment(type, node) {
  const from = seconds(node?.start);
  const to = seconds(node?.end);
  return to > from + 1 ? { type, from, to } : null;
}

export function segmentsFromSkip(skip) {
  return ['op', 'ed'].map((type) => segment(type, skip?.[type])).filter(Boolean);
}

export function segmentsFromClipList(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const match = /^CLIP_TYPE_(OP|ED)$/i.exec(item?.clipType ?? item?.clip_type);
    if (!match) continue;
    const range = segment(match[1].toLowerCase(), item);
    if (range) out.push({ ...range, toast: item.toastText || '' });
  }
  return out;
}

/** 两版 playurl 的分段可能嵌在不同层，浅层空数组不应遮住深层分段。 */
export function findClipList(root) {
  const seen = new WeakSet();
  const queue = [{ node: root, depth: 0 }];
  let empty = null;
  for (let i = 0; i < queue.length; i++) {
    const { node, depth } = queue[i];
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node.clip_info_list)) {
      if (node.clip_info_list.length) return node.clip_info_list;
      empty = node.clip_info_list;
    }
    if (depth === 5) continue;
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') queue.push({ node: value, depth: depth + 1 });
    }
  }
  return empty;
}

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9]\d*$/.test(id);
}

function normalizeMedia(media) {
  const id = String(media.id ?? '').trim();
  const type = media.kind === 'bangumi' ? media.type ?? 'ep' : 'video';
  if (media.kind === 'video') {
    if (!/^(BV[0-9a-z]+|av[1-9]\d*)$/i.test(id)) throw new Error('投稿编号无效');
  } else if (!['ep', 'ss'].includes(type) || !validId(id)) {
    throw new Error('剧集编号无效');
  }
  // ep 已精确指向一集，不应再按 p 选集或重复缓存。
  const page = type === 'ep' ? 1 : media.page ?? 1;
  if (!validId(page) || !Number.isSafeInteger(Number(page))) throw new Error('分集序号无效');
  return { id, type, page: Number(page) };
}

async function resolveVideo({ id, page }) {
  const av = /^av/i.test(id);
  const params = av ? { aid: id.slice(2) } : { bvid: id };
  const { data: pages } = await getJson('/x/player/pagelist', { ...params, jsonp: 'jsonp' });
  if (!Array.isArray(pages)) throw new Error('未获取到分 P 列表');
  const target = pages.some((p) => p?.page != null)
    ? pages.find((p) => Number(p?.page) === page)
    : pages[page - 1];
  if (!target) throw new Error(`未找到第 ${page} P`);
  if (!validId(target.cid)) throw new Error('未获取到当前分 P 的 cid');
  const owner = av ? target.aid : target.bvid;
  if (owner != null && String(owner) !== (av ? id.slice(2) : id)) throw new Error('返回的投稿编号不匹配');

  return {
    kind: 'video',
    bvid: target.bvid || (av ? '' : id),
    aid: target.aid || (av ? Number(id.slice(2)) : 0),
    cid: target.cid,
    // pagelist 固定为秒，即使是超过三小时的长投稿。
    duration: seconds(target.duration) || 0,
    title: target.part || '',
    seriesKey: '',
  };
}

async function resolveBangumi({ id, type, page }) {
  const params = type === 'ss' ? { season_id: id } : { ep_id: id };
  const { result } = await getJson('/pgc/view/web/season', params);
  if (!result) throw new Error('未获取到剧集列表');
  const seasonId = result.season_id ?? (type === 'ss' ? id : '');
  if (type === 'ss' && String(seasonId) !== id) throw new Error('返回的季编号不匹配');

  const main = Array.isArray(result.episodes) ? result.episodes : [];
  const sections = result.sections ?? result.section;
  const extra = Array.isArray(sections)
    ? sections.flatMap((s) => Array.isArray(s?.episodes) ? s.episodes : [])
    : [];
  // ep 可以精确命中特别篇。ss 按正片序号选集，越界时绝不串到花絮或第一集。
  const target = type === 'ep'
    ? [...main, ...extra].find((ep) => String(ep?.id ?? ep?.ep_id) === id)
    : (main.length ? main : extra)[page - 1];
  const epId = target?.id ?? target?.ep_id;
  if (!validId(epId)) throw new Error(type === 'ep' ? `未找到 ep${id}` : `未找到本季第 ${page} 集`);
  if (!validId(target.cid)) throw new Error('未获取到当前剧集的 cid');

  const duration = seconds(target.duration) || 0;
  return {
    kind: 'bangumi',
    bvid: target.bvid || '',
    aid: target.aid || 0,
    cid: target.cid,
    epId,
    seasonId,
    duration: duration > 10000 ? duration / 1000 : duration,
    title: [target.title, target.long_title].filter(Boolean).join(' · '),
    seriesKey: validId(seasonId) ? `ss:${seasonId}` : '',
    skip: target.skip,
  };
}

const PLAY_PATHS = ['/pgc/player/web/playurl', '/pgc/player/web/v2/playurl'];

async function officialSegments({ epId, cid, duration }, skip) {
  let op, ed;
  function addMissing(items) {
    const valid = items.filter((item) => !duration || item.to <= duration + 1);
    const nextOp = op ?? valid.find((item) => item.type === 'op');
    const nextEd = ed ?? valid.find((item) => item.type === 'ed');
    // 同一接口的两段冲突时一起放弃，补充数据冲突时保留已有区间。
    if (nextOp && nextEd && nextOp.to > nextEd.from) return;
    op = nextOp;
    ed = nextEd;
  }

  addMissing(segmentsFromSkip(skip));
  const primary = !!(op || ed);
  let failure = '';
  for (const path of PLAY_PATHS) {
    if (op && ed) break;
    try {
      const params = { ep_id: epId, cid, qn: 0, fnval: 0, fourk: 1 };
      const json = await getJson(path, params, { timeoutMs: 2500 });
      const payload = json.result ?? json.data ?? json;
      if (typeof payload !== 'object' || Array.isArray(payload)) throw new Error('播放信息格式异常');
      if ((payload.ep_id != null && String(payload.ep_id) !== String(epId))
        || (payload.cid != null && String(payload.cid) !== String(cid))) {
        throw new Error('返回的剧集不匹配');
      }
      const list = findClipList(payload);
      if (!list && !json.result && !json.data) throw new Error('未获取到播放信息');
      addMissing(segmentsFromClipList(list));
    } catch (err) {
      failure = err.message;
    }
  }

  const segments = [op, ed].filter(Boolean);
  const source = primary ? 'official' : segments.length ? 'official-clip' : 'none';
  if (failure && segments.length < 2) {
    const error = `备用分段查询失败（${failure}），可重新识别`;
    return { segments, source, partial: true, error, hint: error };
  }
  return { segments, source, hint: segments.length ? '' : '这一集没有官方片头片尾数据，可手动标记后保存' };
}

/** 匿名查询当前分 P 的章节，只传递标题和秒数。章节是否为 OP/ED 由规则层判断。 */
async function videoChapters(id, cid) {
  const av = /^av/i.test(id);
  const field = av ? 'aid' : 'bvid';
  const value = av ? id.slice(2) : id;
  const { data } = await getJson('/x/player/v2', { [field]: value, cid }, {
    credentials: 'omit', timeoutMs: 3000,
  });
  const matchesVideo = av ? validId(data?.aid) && String(data.aid) === value : data?.bvid === value;
  if (!matchesVideo || !validId(data?.cid) || String(data.cid) !== String(cid)) {
    throw new Error('章节与当前投稿或分 P 不匹配');
  }
  if (data.view_points == null) return [];
  if (!Array.isArray(data.view_points)) throw new Error('章节格式异常');
  // 截断会遗漏后面的重叠区间或同名章节，造成误跳。
  if (data.view_points.length > 500) throw new Error('章节数量过多');

  const chapters = [];
  for (const item of data.view_points) {
    const content = typeof item?.content === 'string' && item.content.length <= 200 ? item.content : '';
    const from = seconds(item?.from);
    const to = seconds(item?.to);
    if (!(to > from)) throw new Error('章节时间异常');
    chapters.push({ content, from, to });
  }
  return chapters;
}

async function readMedia(resource, chapters) {
  if (resource.type !== 'video') {
    const { skip, ...info } = await resolveBangumi(resource);
    const ranges = await officialSegments(info, skip);
    return { ok: true, ...info, ...ranges };
  }

  const video = await resolveVideo(resource);
  const result = {
    ok: true, ...video, epId: 0, seasonId: '', segments: [], source: 'none', chapters: [],
    hint: '普通投稿可手动标记片头片尾，或使用固定时长',
  };
  if (!chapters) return result;
  try {
    result.chapters = await videoChapters(resource.id, video.cid);
    result.hint = result.chapters.length ? '' : '当前分 P 没有可用章节，可手动标记片头片尾';
  } catch (err) {
    const error = `章节查询失败（${err.message}），可重新识别`;
    return { ...result, partial: true, error, hint: error };
  }
  return result;
}

/** 同一资源合并并发请求。强制刷新或清缓存后，旧请求只返回给原调用方。 */
async function cachedRequest(key, force, load) {
  if (!force) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.ts < TTL_MS) return { ...hit.data, cached: true };
    if (pending.has(key)) return pending.get(key);
  }
  cache.delete(key);
  const task = load();
  pending.set(key, task);
  try {
    const data = await task;
    if (pending.get(key) === task && !data.partial) {
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      cache.set(key, { ts: Date.now(), data });
    }
    return data;
  } finally {
    if (pending.get(key) === task) pending.delete(key);
  }
}

/** 仅在本地指纹识别开启时调用。不能凭同一作者把不同节目混在一起。 */
async function readVideoGroup({ id, page }, cid) {
  const av = /^av/i.test(id);
  const params = av ? { aid: id.slice(2) } : { bvid: id };
  const { data } = await getJson('/x/web-interface/view', params, {
    credentials: 'omit', timeoutMs: 3000,
  });
  if (!validId(data?.aid) || (av ? String(data.aid) !== params.aid : data.bvid !== id)) {
    throw new Error('返回的投稿编号不匹配');
  }
  // 顶层 cid 通常只指向第一 P，必须核对 pages 中明确标注的当前分 P。
  const matches = Array.isArray(data.pages)
    ? data.pages.filter((row) => validId(row?.page) && Number(row.page) === page)
    : [];
  if (matches.length !== 1 || !validId(matches[0].cid) || String(matches[0].cid) !== String(cid)) {
    throw new Error('返回的分 P 或 cid 不匹配');
  }
  const seasons = [data.season_id, data.ugc_season?.id].filter((v) => v != null && v !== 0 && v !== '0');
  if (!seasons.every(validId) || new Set(seasons.map(String)).size > 1) {
    throw new Error('合集编号无效或冲突');
  }
  const group = seasons.length ? 'collection:' + seasons[0] : 'video:' + data.aid;
  return { ok: true, group, aid: data.aid, cid: matches[0].cid };
}

export async function fetchVideoGroup(media, cid, { force = false } = {}) {
  try {
    if (media?.kind !== 'video' || typeof media.id !== 'string' || !validId(cid)) {
      throw new Error('需提供普通投稿编号和当前分 P 的 cid');
    }
    const resource = normalizeMedia(media);
    const key = ['group', resource.id, resource.page, cid].join(':');
    return await cachedRequest(key, force, () => readVideoGroup(resource, cid));
  } catch (err) {
    return { ok: false, error: '解析投稿分组失败：' + (err.message || err) };
  }
}

export async function fetchSkip(media, { force = false, chapters = false } = {}) {
  if (!media?.kind) return { ok: false, error: '没有可识别的视频信息' };
  if (media.kind === 'cheese') {
    return { ok: true, kind: 'cheese', segments: [], source: 'none', seriesKey: '', hint: '课程页无官方分段，请用手动标记' };
  }
  if (!['video', 'bangumi'].includes(media.kind)) return { ok: false, error: '该页面暂不支持自动识别' };

  try {
    const resource = normalizeMedia(media);
    const withChapters = media.kind === 'video' && chapters === true;
    const key = [resource.type, resource.id, resource.page, withChapters].join(':');
    return await cachedRequest(key, force, () => readMedia(resource, withChapters));
  } catch (err) {
    return { ok: false, error: `解析播放信息失败：${err.message || err}` };
  }
}

export function clearSkipCache() {
  cache.clear();
  pending.clear();
}

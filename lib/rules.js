/* 只处理数据。导航、单集标记和整季规则有不同的生命周期。 */
(() => {
  'use strict';

  const { normalizeRange } = globalThis.BiliOpedParse;
  const TYPES = ['op', 'ed'];
  const chapterLabels = {
    op: /^(?:op|opening|片头|片頭|片头曲|片頭曲|片头op|op片头|片頭op|op片頭)$/i,
    ed: /^(?:ed|ending|片尾|片尾曲|片尾ed|ed片尾)$/i,
  };

  function routeKey(route) {
    if (!route) return '';
    if (route.kind === 'video') return route.id + ':p' + route.page;
    if (route.kind === 'bangumi' && route.type === 'ss' && route.epId) {
      return 'ss:' + route.id + '@' + route.epId;
    }
    return route.type === 'ss' ? route.key + ':p' + route.page : route.key;
  }

  // ss:7 既可能是旧版的本集标记，也可能是整季标记，不再自动使用它。
  function resolveMedia(route, info) {
    if (!route) return null;
    if (route.kind !== 'bangumi') {
      return route.type === 'ss' ? { ...route, key: routeKey(route) } : route;
    }
    if (route.type === 'ep') return route;
    const id = String(info?.epId || '');
    if (!/^[1-9]\d*$/.test(id) || seasonId(info) !== route.id
      || (route.epId !== undefined && id !== String(route.epId))) return { ...route, key: '' };
    return { ...route, type: 'ep', id, key: 'ep:' + id };
  }

  function seasonId(info) {
    if (!info?.ok) return '';
    const id = String(info.seasonId || /^ss:(\d+)$/.exec(info.seriesKey)?.[1] || '');
    return /^[1-9]\d*$/.test(id) ? id : '';
  }

  function matchesRoute(route, info) {
    if (route.kind !== 'bangumi' || !info?.ok) return true;
    if (route.type === 'ep') return String(info.epId) === route.id;
    return !!resolveMedia(route, info).key;
  }

  function detectChapters(chapters, duration) {
    if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(chapters) || chapters.length > 500) return [];
    const found = { op: [], ed: [] };
    const intervals = [];
    for (const row of chapters) {
      if (!row || typeof row.content !== 'string') continue;
      const title = row.content.normalize('NFKC').trim().replace(/[\s·:【】()[\]_-]+/gu, '');
      const type = TYPES.find((key) => chapterLabels[key].test(title));
      const seg = normalizeRange(row, type || 'op', 'chapter');
      if (seg) intervals.push(seg);
      if (type) found[type].push(seg);
    }
    const result = [];
    for (const type of TYPES) {
      if (found[type].length !== 1) continue;
      const seg = found[type][0];
      if (!seg || seg.to > duration + 0.5) continue;
      const length = seg.to - seg.from;
      if (length < 5 || length > Math.min(180, duration / 4)) continue;
      const edge = type === 'op' ? seg.from : duration - seg.to;
      if (edge > Math.min(180, duration * 0.2)) continue;
      // 不能覆盖其他章节，即便它们的标题不是 OP / ED。
      if (intervals.some((s) => s !== seg && Math.min(seg.to, s.to) - Math.max(seg.from, s.from) > 0.25)) continue;
      result.push({ ...seg, to: Math.min(seg.to, duration) });
    }
    return result;
  }

  function selectSegments({ media, settings, info, loading, local, series, duration, fingerprints = [], peerEnding, differentTails = [] }) {
    if (!media?.key) return [];
    const ugc = media.kind === 'video';
    const mode = settings.ugcChapters;
    const chapters = ugc && (mode === 'auto' || mode === 'suggest')
      ? detectChapters(info?.chapters, duration) : [];
    const valid = (row, type, src) => {
      const s = normalizeRange(row, type, src);
      return s && (!duration || s.to <= duration + 1) ? s : null;
    };
    const result = [];
    for (const type of TYPES) {
      const mine = valid(local?.[type], type, 'manual');
      const official = media.kind === 'bangumi' && info?.ok
        ? valid(info.segments?.find((s) => s.type === type), type, 'official') : null;
      let seg = settings.preferManual ? mine || official : official || mine;
      seg ||= valid(series?.[type], type, 'series');
      if (!seg && ugc && !loading) {
        const chapter = chapters.find((s) => s.type === type);
        const match = fingerprints.find((f) => f.type === type && ['audio', 'visual'].includes(f.signal));
        const tailConflict = type === 'ed' && match?.predicted && Math.abs(match.to - duration) <= 1 &&
          differentTails.includes(match.peer);
        const seconds = Number(type === 'op' ? settings.fixedOpSec : settings.fixedEdSec);
        if (chapter && mode === 'auto') {
          seg = chapter;
        } else if (match?.predicted && !tailConflict && ['auto', 'cautious'].includes(settings.ugcFingerprint)) {
          seg = valid(match, type, match.signal);
        } else if (seconds > 0 && seconds <= 600 && duration > seconds + 5) {
          // 用户主动启用的固定规则优先于只作展示的建议。
          seg = type === 'op' ? { type, from: 0, to: seconds, src: 'fixed' }
            : { type, from: duration - seconds, to: duration, src: 'fixed' };
        } else if (chapter) {
          seg = { ...chapter, src: 'suggestion' };
        } else if (type === 'ed' && !info?.chapters?.length && peerEnding?.type === 'ed' && peerEnding.votes >= 1 &&
            ['auto', 'suggest'].includes(settings.ugcEnding)) {
          const auto = settings.ugcEnding === 'auto' && peerEnding.votes >= 2 &&
            !['suggest', 'cautious'].includes(settings.ugcFingerprint);
          seg = valid(peerEnding, type, auto ? 'peerEnding' : 'peerEndingHint');
        } else if (match && ['suggest', 'auto', 'cautious'].includes(settings.ugcFingerprint)) {
          seg = valid(match, type, match.signal + 'Hint');
        }
      }
      if (seg) result.push(seg);
    }
    // 固定头尾相接会直接连跳到结尾。至少留 5 秒空隙，冲突时丢弃低优先级段。
    const gap = result.some((seg) => seg.src === 'fixed') ? 5 : 0;
    if (result.length === 2 && result[0].to + gap > result[1].from) {
      // 互相重叠的区间不能引发连续跳转。保留可解释的单条高优先级规则。
      const rank = { manual: settings.preferManual ? 7 : 6, official: settings.preferManual ? 6 : 7,
        series: 5, chapter: 4, audio: 3, visual: 3, peerEnding: 2, peerEndingHint: 1, fixed: 2, suggestion: 1, audioHint: 1, visualHint: 1 };
      const [op, ed] = result;
      if (rank[op.src] === rank[ed.src]) return [];
      return rank[op.src] > rank[ed.src] ? [op] : [ed];
    }
    return result;
  }

  globalThis.BiliOpedRules = { routeKey, resolveMedia, seasonId, matchesRoute, selectSegments, detectChapters };
})();

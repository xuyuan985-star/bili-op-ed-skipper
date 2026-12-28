/* lib/parse.js — 纯函数工具（普通脚本，内容脚本与弹窗共用）
 * 挂载到 globalThis.BiliOpedParse，避免内容脚本无法使用 ESM import 的限制。
 */
(() => {
  'use strict';

  const SETTINGS_DEFAULTS = {
    enabled: true,
    autoSkip: true,
    autoSkipOp: true,
    autoSkipEd: true,
    preferManual: true,
    edAction: 'jump', // jump=跳到片尾结束 | pause=停在片尾开头 | next=切下一集
    delaySec: 0,
    ugcChapters: 'suggest', // off | suggest | auto
    ugcEnding: 'auto', // 独立于本地音画学习，仅核对同一投稿的公开片尾预览图
    ugcPreview: true, // 仅在快速模式有跨集模板时按需核对进度条预览图
    ugcFingerprint: 'off', // off | suggest | auto | cautious，启用后才分析播放中的音视频
    fixedOpSec: 0,
    fixedEdSec: 0,
    showPanel: true,
    showToast: true,
    panelCollapsed: false,
    panelOpacity: 1,
    panelPos: null,
    autoCollapseFullscreen: true,
    hideInMini: true,
    prefetchNext: true,
  };

  const TYPE_LABEL = { op: '片头 OP', ed: '片尾 ED' };
  const SOURCE_LABEL = {
    official: '官方',
    manual: '我的标记',
    series: '本季规则',
    fixed: '固定时长',
    chapter: '投稿章节',
    audio: '音频指纹',
    visual: '画面匹配',
    audioHint: '音频建议',
    visualHint: '画面建议',
    peerEnding: '分 P 片尾',
    peerEndingHint: '分 P 建议',
    suggestion: '章节建议',
  };

  // 缺省与损坏的参数要分开。别名或重复参数冲突时不能默选其一。
  function readId(params, ...names) {
    const values = names.flatMap((name) => params.getAll(name));
    if (!values.length) return undefined;
    return /^[1-9]\d*$/.test(values[0]) && values.every((v) => v === values[0]) ? values[0] : null;
  }

  function videoMedia(id, page) {
    return { kind: 'video', id, page, key: 'v:' + id.toLowerCase() + ':p' + page };
  }

  /** 从 URL 解析出当前播放资源；识别不了返回 null */
  function parseMedia(href) {
    let url;
    try {
      url = new URL(href);
    } catch (err) {
      return null;
    }
    if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null;

    const path = url.pathname;
    const params = url.searchParams;
    const rawPage = readId(params, 'p');
    const page = Number(rawPage ?? 1);
    if (rawPage === null || !Number.isSafeInteger(page)) return null;
    let m;

    if ((m = path.match(/^\/(?:s\/)?video\/(BV[0-9A-Za-z]+|av[1-9]\d*)(?:\/|$)/i))) {
      return videoMedia(m[1], page);
    }
    if ((m = path.match(/^\/bangumi\/play\/(ep|ss)([1-9]\d*)(?:\/|$)/i))) {
      const type = m[1].toLowerCase();
      const route = { kind: 'bangumi', type, id: m[2], page, key: type + ':' + m[2] };
      if (type === 'ss') {
        const epId = readId(params, 'ep_id', 'epId');
        if (epId === null) return null;
        if (epId) {
          route.epId = epId;
          route.key += '@' + epId;
        }
      }
      // 无效提示只关闭预取，不影响当前集解析。
      const next = readId(params, 'next_ep_id', 'nextEpId');
      if (next !== undefined) route.nextEpId = next;
      return route;
    }
    if ((m = path.match(/^\/cheese\/play\/(ep|ss)([1-9]\d*)(?:\/|$)/i))) {
      const type = m[1].toLowerCase();
      return { kind: 'cheese', type, id: m[2], page, key: `cheese:${type}:${m[2]}` };
    }
    // medialist 的当前投稿在路径里，list 连播则优先采用页面更新的查询参数。
    const list = /^\/(medialist|list)\//i.exec(path)?.[1].toLowerCase();
    const inPath = list && path.split('/').reverse().find((s) => /^(BV[0-9A-Za-z]+|av[1-9]\d*)$/i.test(s));
    if (list === 'medialist' && inPath) return videoMedia(inPath, page);
    const bv = params.get('bvid');
    if (bv && /^BV[0-9A-Za-z]+$/i.test(bv)) {
      return params.getAll('bvid').every((v) => v === bv) ? videoMedia(bv, page) : null;
    }
    const aid = readId(params, 'aid');
    if (aid) return videoMedia('av' + aid, page);
    if (!list) return null;
    const oid = readId(params, 'oid');
    if (oid && readId(params, 'otype') === '2') return videoMedia('av' + oid, page);
    return inPath ? videoMedia(inPath, page) : null;
  }

  /** 秒 → mm:ss / h:mm:ss */
  function formatTime(sec) {
    let s = Number(sec);
    if (!Number.isFinite(s) || s < 0) s = 0;
    s = Math.floor(s);
    const pad = (n) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
  }

  /** 页面展示用的一句话描述 */
  function describeMedia(media) {
    if (!media) return '未识别页面';
    if (media.kind === 'video') return `${media.id}${media.page > 1 ? ` · P${media.page}` : ''}`;
    if (media.kind === 'bangumi') return `${media.type === 'ep' ? '剧集' : '番剧'} ${media.id}`;
    if (media.kind === 'cheese') return `课程 ${media.id}`;
    return '未识别页面';
  }

  /** 校验并规整一条区间 */
  function normalizeRange(raw, type, src) {
    if (!raw || !['op', 'ed'].includes(type)) return null;
    const valid = (n) => typeof n === 'number' || (typeof n === 'string' && n.trim() !== '');
    if (!valid(raw.from) || !valid(raw.to)) return null;
    const from = Number(raw.from);
    const to = Number(raw.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
    if (from < 0 || to <= from + 1) return null;
    return { type, from, to, src: src || raw.src || 'official' };
  }

  const api = {
    SETTINGS_DEFAULTS,
    TYPE_LABEL,
    SOURCE_LABEL,
    parseMedia,
    formatTime,
    describeMedia,
    normalizeRange,
  };

  globalThis.BiliOpedParse = api;
})();

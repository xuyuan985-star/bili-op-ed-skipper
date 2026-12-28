/* 隔离世界控制器。路由变化、存储和播放器事件在此汇合。 */
(() => {
  'use strict';

  const { SETTINGS_DEFAULTS, SOURCE_LABEL, TYPE_LABEL, parseMedia, formatTime, describeMedia } = globalThis.BiliOpedParse;
  const R = globalThis.BiliOpedRules;
  if (window.__BILI_OPED_CONTENT__ && !window.__BILI_OPED_DEAD__ &&
      Date.now() - window.__BILI_OPED_PING__ < 4000) return;
  window.__BILI_OPED_DISPOSE__?.();
  window.__BILI_OPED_CONTENT__ = true;
  window.__BILI_OPED_DEAD__ = false;
  window.__BILI_OPED_PING__ = Date.now();
  const generation = window.__BILI_OPED_GEN__ = (window.__BILI_OPED_GEN__ || 0) + 1;
  const listeners = new AbortController();
  const { signal } = listeners;
  const listen = (target, event, fn) => target.addEventListener(event, fn, { capture: true, signal });
  const timers = [];
  let settings = { ...SETTINGS_DEFAULTS };
  let marks = {}, disabledMap = {}, fpAliases = {};
  const changingDisabled = new Set();
  let learning = null, learningTimer = 0;
  let ending = null, forceEnding = false;
  let route = null, media = null, info = {}, seriesKey = '';
  let segments = [], loading = false, duration = 0;
  let panel, collapsed = false, pending = null;
  let boundVideo = null, source = '', previous = null, lastPosition = 0;
  let nextRequest = null, prefetched = false;
  let href = '', sequence = 0, nonce = 0;

  function alive() {
    try {
      return !signal.aborted && generation === window.__BILI_OPED_GEN__ && !!chrome.runtime.id;
    } catch {
      return false;
    }
  }

  function dispose() {
    if (signal.aborted) return;
    listeners.abort();
    sequence++;
    stopLearning(false);
    timers.forEach(clearInterval);
    engine.reset();
    panel?.destroy();
    try {
      chrome.runtime.onMessage.removeListener?.(onMessage);
      chrome.storage.onChanged.removeListener?.(onStorage);
    } catch { /* 扩展已重载 */ }
    if (window.__BILI_OPED_GEN__ === generation) {
      window.__BILI_OPED_CONTENT__ = false;
      window.__BILI_OPED_DEAD__ = true;
      window.__BILI_OPED_PING__ = 0;
    }
  }

  // 推荐列表的悬停预览可能比正片更早挂载，不能把它用作跳转或学习目标。
  const preview = '#reco_list,.bili-video-card,.bili-video-card__wrap,[class*="recommend-list"],#bili-oped-host';
  const primary = '.bpx-player-video-wrap,#bilibili-player-video-wrap,.bilibili-player-video-wrap';
  const container = '#bilibili-player,.bpx-player-container,.bpx-player-primary-area,#player_module';
  function getVideo() {
    let player = null, standalone = null, count = 0;
    for (const video of document.getElementsByTagName('video')) {
      if (video.closest(preview)) continue;
      if (video.closest(primary)) return video;
      if (video.closest(container)) player ??= video;
      standalone = video;
      count++;
    }
    return player || (count === 1 ? standalone : null);
  }

  function send(action, target) {
    let node = document.getElementById('bili-oped-bridge');
    if (!node) {
      node = document.createElement('div');
      node.id = 'bili-oped-bridge';
      node.hidden = true;
      document.documentElement.appendChild(node);
    }
    const token = String(++nonce);
    node.setAttribute('data-cmd', [action, target, token].join('|'));
    node.dispatchEvent(new Event('bili-oped-command-v2', { bubbles: true }));
    const [ack, via] = (node.getAttribute('data-ack') || '').split('|');
    return ack === token && ['player', 'button'].includes(via) ? via : 'none';
  }

  function notify(text, undoMs) {
    if (settings.showToast && alive()) panel?.notify(text, undoMs);
  }

  const engine = new globalThis.BiliOpedEngine({
    send, notify, dismissUndo: () => panel?.dismissUndo(),
    current: (video) => alive() && video === getVideo() && !disabled() &&
      R.routeKey(route) === R.routeKey(parseMedia(location.href)),
  });
  window.__BILI_OPED_DISPOSE__ = dispose;

  function disabled() {
    return !!(media?.key && (disabledMap[media.key] || changingDisabled.has(media.key)));
  }

  function legacyKey() {
    if (!seriesKey.startsWith('series:')) return '';
    const key = seriesKey.replace(/^series:/, 'ss:');
    return key && marks[key] && !marks[media.key] && !marks[seriesKey] ? key : '';
  }

  function durationMismatch(video) {
    const total = videoDuration(video);
    return !!(info.duration && total && Math.abs(total - info.duration) > Math.max(3, total * 0.01));
  }

  function stopLearning(save = true) {
    clearInterval(learningTimer);
    learning?.close(save);
    learning = null;
  }

  function syncLearning(video, mismatch) {
    const active = route?.kind === 'video' && settings.enabled && !disabled() && !loading && info.ok && info.cid &&
      !previous && !mismatch && ['auto', 'cautious', 'suggest'].includes(settings.ugcFingerprint) &&
      video?.currentSrc && !video.srcObject && !video.mediaKeys && videoDuration(video) >= 60;
    const cautious = settings.ugcFingerprint === 'cautious';
    const preview = settings.ugcFingerprint === 'auto' && settings.ugcPreview && settings.autoSkip &&
      settings.autoSkipOp && !marks[media?.key]?.op && !marks[seriesKey]?.op && !info.chapters?.length;
    if (learning && (!active || cautious !== learning.cautious || preview !== learning.preview || video !== learning.video || video.currentSrc !== learning.src ||
        Math.abs(video.duration - learning.duration) > 0.5)) {
      stopLearning();
      refresh();
    }
    if (!active || learning || video.paused || video.ended || video.readyState < 2) return;
    const key = R.routeKey(route);
    const current = () => alive() && video === getVideo() && video.currentSrc === source &&
      settings.enabled && !disabled() && R.routeKey(parseMedia(location.href)) === key;
    learning = new globalThis.BiliOpedLearning({
      video, media, info, marks, cautious, preview, lookup, current, alias: fpAliases[media.id],
      update: (result) => {
        refresh();
        if (!result.predicted) notify('已学到跨集重复片段，后续集可提前识别');
      },
    });
    learningTimer = setInterval(() => {
      if (!learning || learning.closed) return clearInterval(learningTimer);
      try {
        learning.poll();
      } catch {
        learning.fail();
      }
    }, 100);
  }

  // 不依赖已播放的历史；同投稿片尾比对只由当前播放器启动，预取下一集时不发图集请求。
  function syncEnding(video, total, mismatch) {
    const active = route?.kind === 'video' && info.ok && info.endingPeers?.length && !loading &&
      settings.enabled && settings.autoSkip && settings.autoSkipEd && ['auto', 'suggest'].includes(settings.ugcEnding) &&
      !disabled() && !previous && !mismatch && video?.currentSrc && !video.srcObject && !video.mediaKeys &&
      total >= 60 && Math.abs(total - info.duration) <= 1.5 &&
      !marks[media?.key]?.ed && !marks[seriesKey]?.ed && !Number(settings.fixedEdSec) &&
      !info.chapters?.length;
    if (ending && (!active || ending.video !== video || ending.source !== video.currentSrc ||
        Math.abs(ending.duration - total) > 0.25)) {
      ending = null;
      refresh();
    }
    // 图集服务器暂时断线时，只在本集仍播放且开关有效的情况下补查一次。切 P 后不留定时任务。
    const retry = ending?.retryAt && Date.now() >= ending.retryAt;
    if (!active || (ending && !retry) || pending || video.seeking || video.paused || video.ended || video.readyState < 2) return;
    const state = ending = {
      video, source: video.currentSrc, duration: total, hint: '正在对比同一投稿的片尾…',
      segment: retry ? ending.segment : undefined,
      differentTails: retry ? ending.differentTails : [],
    };
    const ticket = sequence;
    const key = R.routeKey(route);
    render();
    lookup({
      cmd: 'getEnding', force: forceEnding,
      media: { id: media.id, page: media.page, cid: info.cid, duration: info.duration, peers: info.endingPeers },
    }).then(response => {
      if (!alive() || state !== ending || ticket !== sequence || R.routeKey(parseMedia(location.href)) !== key ||
          video !== getVideo() || video.currentSrc !== state.source || Math.abs(videoDuration(video) - total) > 0.25) return;
      const seg = response?.segment;
      if (Array.isArray(response?.differentTails)) state.differentTails = response.differentTails;
      if (response?.ok && seg?.type === 'ed' && seg.to === info.duration && seg.from < total && seg.votes >= 1) {
        state.segment = { ...seg, to: total };
        state.hint = '已核对另外 ' + seg.votes + ' 个分 P 的片尾';
      } else if (state.segment && !response?.ok) {
        state.hint = '仅核对到 1 个分 P，其他预览图暂不可用';
      } else {
        state.segment = undefined;
        state.hint = response?.ok ? '未找到足够一致的分 P 片尾' : '片尾预览图暂不可用，可点重新识别';
      }
      if (response?.retryable && !retry) {
        state.retryAt = Date.now() + 30000;
        state.hint = '片尾预览图连接中断，播放中将自动重试一次';
      }
      refresh();
    });
    forceEnding = false;
  }

  function seriesLabel() {
    return seriesKey.startsWith('ugc:') ? '本投稿' : '本季';
  }

  function editScope() {
    return JSON.stringify([media?.key, seriesKey, marks[media?.key], marks[seriesKey]]);
  }

  function snapshot() {
    const video = getVideo();
    let hint = info.hint || '';
    if (info.chapters?.length && !segments.length && !disabled()) hint = '章节中没有明确且可信的片头片尾，可手动标记';
    if (segments.some((s) => s.src === 'suggestion')) hint = '章节建议仅供手动跳过，可在下方开启自动跳过';
    const fpStatus = learning ? [learning.status, learning.signal].filter(Boolean).join(' · ') : '';
    if (fpStatus && !info.chapters?.length) hint = '';
    const ed = segments.find(s => s.type === 'ed');
    if (ending && !ed) hint = ending.hint;
    if (ed?.src === 'peerEnding') hint = ending.hint;
    if (ed?.src === 'peerEndingHint') hint = ending.hint + '，仅提示';
    const waiting = previous ? '正在切换视频' : durationMismatch(video) ? '时长不符，暂停自动跳过' : '';
    return {
      media: media && { ...media, label: describeMedia(media) },
      fpStatus, fpAlias: media?.kind === 'video' ? fpAliases[media.id] || '' : '',
      segments, officialCount: info.segments?.length || 0,
      loading, error: info.error || '', hint: waiting || hint, waiting, seriesKey, disabled: disabled(),
      editScope: editScope(), seriesLabel: seriesLabel(), hasSeries: !!(seriesKey && marks[seriesKey]),
      duration, time: video?.currentTime || 0,
      hasMark: !!(media?.key && marks[media.key]), legacy: !!legacyKey(),
    };
  }

  function pendingLabel() {
    return pending ? pending.type.toUpperCase() + ' 起点 ' + formatTime(pending.time) : '';
  }

  function render() {
    panel?.render(snapshot(), settings, collapsed, pendingLabel());
  }

  function refresh() {
    segments = disabled() ? [] : R.selectSegments({
      media, info, duration, settings, loading, peerEnding: ending?.segment, differentTails: ending?.differentTails,
      fingerprints: learning?.ranges, local: marks[media?.key], series: marks[seriesKey],
    });
    render();
  }

  function lookup(request) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(request, (response) => {
          const error = chrome.runtime.lastError?.message;
          resolve(error || !response ? { ok: false, error: error || '后台无响应' } : response);
        });
      } catch (err) {
        resolve({ ok: false, error: String(err.message || err) });
      }
    });
  }

  async function recognize(force = false) {
    stopLearning();
    ending = null;
    forceEnding = force;
    const ticket = ++sequence;
    loading = !!route;
    prefetched = false;
    info = {};
    seriesKey = '';
    media = R.resolveMedia(route, info);
    refresh();
    if (!route) return;

    const { kind, id, page, type, epId, nextEpId } = route;
    const response = await lookup({
      cmd: 'getSkip', media: { kind, id, page, type, epId, nextEpId }, force,
      chapters: kind === 'video' && ['suggest', 'auto'].includes(settings.ugcChapters),
    });
    if (!alive() || ticket !== sequence || R.routeKey(route) !== R.routeKey(parseMedia(location.href))) return;
    loading = false;
    info = R.matchesRoute(route, response) ? response : { ok: false, error: '返回的剧集与当前页不匹配' };
    media = R.resolveMedia(route, info);
    if (kind === 'bangumi' && R.seasonId(info)) seriesKey = 'series:' + R.seasonId(info);
    if (kind === 'video' && info.ok && /^ugc:(?:[1-9]\d*|BV[0-9A-Za-z]+)$/.test(info.seriesKey)) {
      seriesKey = info.seriesKey;
    }
    duration = videoDuration(getVideo()) || info.duration || 0;
    refresh();
  }

  // 只预热已核实的相邻条目。使用后台同一份缓存，结果不回写当前页，也不继续预取。
  function prefetchNext(video, total) {
    if (prefetched || !settings.prefetchNext || !settings.enabled || disabled() || pending ||
        !info.ok || !info.nextMedia || video.paused || video.seeking || video.ended || video.readyState < 2 ||
        total < 60 || !Number.isFinite(video.currentTime)) return;
    // 较长的 ED 可能在常规预取窗口前就触发切集。提前到自动动作前 15 秒，但不越过正片中点。
    let start = total - Math.min(90, total * 0.15);
    if (settings.autoSkip && settings.autoSkipEd && settings.edAction !== 'pause') {
      const ed = segments.find(s => s.type === 'ed' && !['suggestion', 'audioHint', 'visualHint', 'peerEndingHint'].includes(s.src));
      if (ed && total - ed.from <= (ed.src === 'peerEnding' ? 480 : 300)) start = Math.min(start, Math.max(total / 2, ed.from - 15));
    }
    if (video.currentTime < start) return;
    const current = parseMedia(location.href);
    if (R.routeKey(current) !== R.routeKey(route) ||
        (current.nextEpId !== undefined && current.nextEpId !== info.nextMedia.id)) return;
    prefetched = true;
    void lookup({
      cmd: 'prefetch', media: info.nextMedia,
      chapters: info.nextMedia.kind === 'video' && ['suggest', 'auto'].includes(settings.ugcChapters),
    });
  }

  function verifyNavigation(video, mismatch) {
    if (!nextRequest) return;
    if (performance.now() - nextRequest.start >= 4000) {
      notify('未确认切集，请手动切换');
      nextRequest = null;
    } else if (!previous && !mismatch && video?.readyState >= 1 && !video.ended && videoDuration(video) &&
        info.ok && media?.key && media.key !== nextRequest.key) {
      notify('已切到下一集');
      nextRequest = null;
    }
  }

  function nextAction() {
    const op = engine.active;
    return op?.action === 'next' && ['player', 'button'].includes(op.via)
      ? { key: media?.key, start: op.start } : null;
  }

  function watchUrl() {
    if (href === location.href) return;
    href = location.href;
    const next = parseMedia(href);
    if (route && R.routeKey(next) === R.routeKey(route)) return;
    nextRequest = nextAction() || (previous?.settleUntil ? nextRequest : null);
    // SPA 有时先改地址栏，旧视频仍在片尾。等换源、换节点或进度重置后再允许自动动作。
    previous = !previous?.settleUntil && route && boundVideo && boundVideo.currentTime > 1 && boundVideo.currentTime >= lastPosition - 0.5
      ? { time: boundVideo.currentTime } : null;
    route = next;
    engine.reset();
    pending = null;
    duration = 0;
    recognize();
  }

  function videoDuration(video) {
    return Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : 0;
  }

  function tick(metadata = false) {
    if (!alive()) return dispose();
    window.__BILI_OPED_PING__ = Date.now();
    const oldRoute = route;
    watchUrl();
    const video = getVideo();
    if (video !== boundVideo || video?.currentSrc !== source) {
      // 也可能先换源再更新地址。只在替换已有视频时等两轮巡检，同页切画质会自行恢复。
      const sourceFirst = previous?.settleUntil || (!previous && oldRoute === route && boundVideo &&
        (source || video !== boundVideo));
      // 播放器已接收切集命令时，保留原有的 4 秒确认期限，不能把它当成切换画质。
      if (sourceFirst) nextRequest ??= nextAction();
      if (boundVideo) {
        engine.cancel();
        pending = null;
      }
      boundVideo = video;
      source = video?.currentSrc;
      previous = sourceFirst ? { settleUntil: performance.now() + 500 } : null;
      duration = videoDuration(video) || info.duration || 0;
      refresh();
    }
    if (!video) {
      syncEnding(null, 0, true);
      syncLearning(null, true);
      return verifyNavigation(null, true);
    }
    lastPosition = video.currentTime;
    if (previous?.settleUntil) {
      if (!nextRequest && performance.now() >= previous.settleUntil) {
        previous = null;
        render();
      }
    } else if (previous && (metadata === true || video.currentTime < previous.time - 0.5)) {
      // 原视频的迟到 seeked 不能单独证明已切集。
      previous = null;
      render();
    }
    const total = videoDuration(video);
    if (total && Math.abs(total - duration) > 0.25) {
      duration = total;
      refresh();
    }
    const mismatch = durationMismatch(video);
    syncEnding(video, total, mismatch);
    verifyNavigation(video, mismatch);
    if (!previous && !mismatch) prefetchNext(video, total);
    syncLearning(video, mismatch);
    const waitForOfficial = loading && route?.kind === 'bangumi' && !settings.preferManual;
    const suspend = pending || previous || mismatch || disabled() || (waitForOfficial && !engine.active);
    engine.step(video, segments, settings, !!suspend);
  }

  function onStorage(changes, area) {
    if (!alive()) return dispose();
    if (area === 'sync') {
      const oldMode = settings.ugcChapters;
      for (const [key, change] of Object.entries(changes)) {
        if (Object.hasOwn(SETTINGS_DEFAULTS, key)) settings[key] = change.newValue ?? SETTINGS_DEFAULTS[key];
      }
      if (changes.panelCollapsed) collapsed = !!settings.panelCollapsed;
      if (settings.ugcFingerprint === 'off' || !settings.enabled) stopLearning();
      if (route?.kind === 'video' && (oldMode === 'off') !== (settings.ugcChapters === 'off')) {
        engine.cancel();
        recognize();
        return;
      }
    } else if (area === 'local') {
      if (!changes.marks && !changes.disabled && !changes.fpAliases && !changes.fpEpoch) return;
      if (changes.fpAliases) fpAliases = changes.fpAliases.newValue || {};
      if (changes.fpEpoch || changes.fpAliases) stopLearning(!changes.fpEpoch);
      if (changes.marks) replaceMarks(changes.marks.newValue || {});
      if (changes.disabled) disabledMap = changes.disabled.newValue || {};
    } else return;
    refresh();
    tick();
  }

  // 只提交用户正在编辑的记录。后台按顺序合并；并发更新同一项时由后台拒绝过期操作。
  async function saveMarks(updates, message) {
    const ticket = sequence;
    const before = marks;
    const changes = Object.entries(updates).map(([key, after]) => ({ key, before: marks[key] ?? null, after }));
    const result = await lookup({ cmd: 'editMarks', action: 'patch', changes });
    if (alive()) {
      if (result.ok && marks === before) {
        replaceMarks(result.marks);
        refresh();
      }
      if (ticket === sequence) {
        if (result.ok) notify(typeof message === 'function' ? message() : message);
        else notify(result.error || '标记保存失败，请重试');
      }
    }
    return { ok: result.ok, error: result.error };
  }

  function replaceMarks(next) {
    // 匹配器在载入历史时会复制手动边界，清空或修改标记后必须重新构建。
    if (learning && (!learning.historyKeys ||
        learning.historyKeys.some(key => JSON.stringify(marks[key]) !== JSON.stringify(next[key])))) {
      stopLearning();
    }
    marks = next;
  }

  function canEdit() {
    const displayed = media?.key;
    watchUrl();
    if (previous || displayed !== media?.key) {
      notify('视频正在切换，请确认当前视频后重试');
      return false;
    }
    if (media?.key) return true;
    notify(loading ? '正在定位当前剧集，请稍后重试' : '未定位到当前视频，无法保存标记');
    return false;
  }

  function mark(type, edge) {
    if (!canEdit()) return;
    const video = getVideo();
    if (!video || !Number.isFinite(video.currentTime)) return notify('未找到播放器');
    const time = Math.round(video.currentTime * 10) / 10;
    if (edge === 'from') {
      engine.cancel();
      pending = { type, time, video, src: video.currentSrc, key: media.key };
      notify(pendingLabel() + '，到终点后点「止」');
      render();
      return;
    }
    if (pending?.type !== type || pending.video !== video || pending.src !== video.currentSrc || pending.key !== media.key) {
      return notify('请先点「起」记录开始位置');
    }
    const from = pending.time;
    if (time <= from + 1) return notify('终点必须比起点晚 1 秒以上');
    const entry = { ...marks[media.key], [type]: { from, to: time, at: Date.now() } };
    pending = null;
    saveMarks({ [media.key]: entry }, '已保存' + TYPE_LABEL[type] + ' ' + formatTime(from) + ' – ' + formatTime(time));
  }

  function clearMarks(type) {
    if (!canEdit()) return;
    const key = media.key;
    const updates = {};
    const hasSeries = !type && seriesKey && marks[seriesKey];
    if (!type || pending?.type === type) pending = null;
    if (!marks[key] && !hasSeries) {
      render();
      return notify('本视频没有手动标记');
    }
    const what = type ? TYPE_LABEL[type] + ' 标记' : hasSeries
      ? (marks[key] ? '手动标记和' : '') + seriesLabel() + '规则' : '手动标记';
    if (type) {
      const entry = { ...marks[key] };
      delete entry[type];
      updates[key] = entry.op || entry.ed ? entry : null;
    } else {
      if (marks[key]) updates[key] = null;
      if (hasSeries) updates[seriesKey] = null;
    }
    engine.cancel();
    return saveMarks(updates, () => {
      const seg = type ? segments.find((s) => s.type === type) : segments[0];
      const sourceName = seg?.src === 'series' ? seriesLabel() + '规则' : SOURCE_LABEL[seg?.src];
      return '已清除' + what + (seg ? '，改用' + sourceName + '数据' : '');
    });
  }

  function applyToSeries() {
    if (!canEdit() || !seriesKey || !marks[media.key]) return;
    const merged = { ...marks[seriesKey], ...marks[media.key] };
    return saveMarks({ [seriesKey]: merged }, seriesKey.startsWith('ugc:')
      ? '已套用到本投稿所有分 P' : '已套用到本季全部剧集');
  }

  function restore() {
    if (!canEdit() || !legacyKey()) return;
    saveMarks({ [media.key]: { ...marks[legacyKey()] } }, '旧标记已复制到本集');
  }

  async function toggleDisabled() {
    if (!canEdit()) return { ok: false, error: '请确认当前视频后重试' };
    const key = media.key;
    if (changingDisabled.has(key)) return { ok: false, error: '正在保存，请稍后再试' };
    const ticket = sequence, before = disabledMap, off = !disabled();
    // 在后台确认写入前先暂停动作，避免片尾临界处仍然跳转。
    changingDisabled.add(key);
    engine.cancel();
    refresh();
    const result = await lookup({ cmd: 'editPreference', field: 'disabled', key, value: off });
    changingDisabled.delete(key);
    if (alive()) {
      if (result.ok && disabledMap === before) {
        if (off) disabledMap[key] = true;
        else delete disabledMap[key];
      }
      refresh();
      if (ticket === sequence && key === media?.key) {
        if (result.ok) notify(off ? '本视频已禁用 OP/ED 跳过' : '已恢复本视频的 OP/ED 跳过');
        else notify(result.error || '保存失败，请重试');
      }
    }
    return result;
  }

  function manualSkip(type) {
    watchUrl();
    if (previous) return notify('正在切换视频，请稍后再跳过');
    if (disabled()) return notify('本视频已禁用跳过，点击「启用」恢复');
    const seg = segments.find((s) => s.type === type);
    if (!seg) return notify('没有' + TYPE_LABEL[type] + '区间');
    pending = null;
    render();
    if (!engine.start(getVideo(), seg)) notify('播放器未就绪，请稍后重试');
  }

  function saveAppearance(change) {
    Object.assign(settings, change);
    chrome.storage.sync.set(change, () => {
      if (alive() && chrome.runtime.lastError) notify('未能保存浮窗偏好，请稍后再试');
    });
  }

  function togglePanel() {
    if (panel?.toggleTemporary()) return;
    collapsed = !collapsed;
    saveAppearance({ panelCollapsed: collapsed });
    render();
  }

  function hotkey(event) {
    if (event.repeat || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.target?.matches?.('input, textarea, select') || event.target?.isContentEditable) return;
    const keys = {
      o: () => manualSkip('op'), e: () => manualSkip('ed'), p: togglePanel,
      1: () => mark('op', 'from'), 2: () => mark('op', 'to'),
      3: () => mark('ed', 'from'), 4: () => mark('ed', 'to'),
    };
    const fn = keys[event.key.toLowerCase()];
    if (!fn) return;
    event.preventDefault();
    fn();
  }

  function onMessage(msg, sender, respond) {
    if (!alive() || !panel) return;
    watchUrl();
    if (msg?.expectedKey && msg.expectedKey !== media?.key) {
      respond({ ok: false, error: '视频已切换，请重新确认操作' });
      return;
    }
    if (msg?.expectedScope && msg.expectedScope !== editScope()) {
      respond({ ok: false, error: '标记或套用范围有变化，请重新确认' });
      return;
    }
    switch (msg?.cmd) {
      case 'getState': respond({ ok: true, state: snapshot() }); return;
      case 'skip': manualSkip(msg.type === 'ed' ? 'ed' : 'op'); break;
      case 'clearMarks':
      case 'applyToSeries': {
        const result = msg.cmd === 'clearMarks' ? clearMarks() : applyToSeries();
        if (!result) {
          respond({ ok: false, error: '当前没有可操作的标记，请确认视频及标记状态' });
          return;
        }
        result.then(respond);
        return true;
      }
      case 'toggleDisabled': toggleDisabled().then(respond); return true;
      case 'rescan':
        pending = null;
        engine.reset();
        recognize(true);
        break;
      case 'toast': notify(String(msg.text || '')); break;
      default: return;
    }
    respond({ ok: true });
  }

  async function boot() {
    const [sync, local] = await Promise.all([
      new Promise((resolve) => chrome.storage.sync.get(SETTINGS_DEFAULTS, resolve)),
      new Promise((resolve) => chrome.storage.local.get({ marks: {}, disabled: {}, fpAliases: {} }, resolve)),
    ]);
    if (!alive()) return dispose();
    settings = { ...SETTINGS_DEFAULTS, ...sync };
    marks = local?.marks || {};
    disabledMap = local?.disabled || {};
    fpAliases = local?.fpAliases || {};
    collapsed = !!settings.panelCollapsed;
    panel = new globalThis.BiliOpedPanel({
      toggle: toggleDisabled, collapse: togglePanel, pill: togglePanel,
      savePosition: (panelPos) => saveAppearance({ panelPos }),
      undo: () => {
        watchUrl();
        if (settings.showToast && !pending && !previous && !durationMismatch(getVideo())) engine.undo(getVideo());
      },
      'skip-op': () => manualSkip('op'), 'skip-ed': () => manualSkip('ed'),
      'del-op': () => clearMarks('op'), 'del-ed': () => clearMarks('ed'),
      clear: () => clearMarks(), series: applyToSeries, restore, mark,
    });
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorage);
    listen(window, 'popstate', tick);
    listen(document, 'fullscreenchange', () => panel.relocate());
    listen(document, 'webkitfullscreenchange', () => panel.relocate());
    listen(document, 'keydown', hotkey);
    listen(document, 'keydown', (e) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) engine.cancel();
    });
    listen(document, 'pointerdown', (e) => {
      if (e.target?.closest?.('[role="slider"], [class*="progress"]')) engine.cancel();
    });
    listen(document, 'seeking', (e) => {
      engine.onSeeking(e.target);
      if (learning?.video === e.target) learning.interrupt();
    });
    listen(document, 'pause', (e) => {
      if (learning?.video === e.target) learning.flush();
    });
    listen(document, 'ended', (e) => {
      if (learning?.video === e.target) learning.poll();
    });
    listen(window, 'pagehide', () => {
      ending = null;
      engine.clearUndo();
      stopLearning();
      refresh();
    });
    listen(window, 'pageshow', tick);
    for (const name of ['loadedmetadata', 'playing', 'timeupdate', 'seeked', 'durationchange']) {
      listen(document, name, (e) => {
        if (!(e.target instanceof HTMLVideoElement) || e.target !== getVideo()) return;
        tick(name === 'loadedmetadata');
      });
    }
    tick();
    timers.push(setInterval(tick, 250), setInterval(() => {
      if (settings.showPanel) panel.live(snapshot(), settings, pendingLabel());
    }, 500), setInterval(() => panel.relocate(), 1500));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true, signal });
  } else boot();
})();

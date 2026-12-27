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
  let learning = null, learningTimer = 0;
  let route = null, media = null, info = {}, seriesKey = '';
  let segments = [], loading = false, duration = 0;
  let panel, collapsed = false, pending = null;
  let boundVideo = null, source = '', previous = null, lastPosition = 0;
  let nextRequest = null;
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

  function getVideo() {
    return document.querySelector('.bpx-player-video-wrap video, #bilibili-player-video-wrap video') ||
      document.querySelector('#bilibili-player video, .bpx-player-container video') ||
      document.querySelector('video');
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
    return !!(media?.key && disabledMap[media.key]);
  }

  function legacyKey() {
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
    if (learning && (!active || cautious !== learning.cautious || video !== learning.video || video.currentSrc !== learning.src ||
        Math.abs(video.duration - learning.duration) > 0.5)) {
      stopLearning();
      refresh();
    }
    if (!active || learning || video.paused || video.ended || video.readyState < 2) return;
    const key = R.routeKey(route);
    const current = () => alive() && video === getVideo() && video.currentSrc === source &&
      settings.enabled && !disabled() && R.routeKey(parseMedia(location.href)) === key;
    learning = new globalThis.BiliOpedLearning({
      video, media, info, marks, cautious, lookup, current, alias: fpAliases[media.id],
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

  function snapshot() {
    const video = getVideo();
    let hint = info.hint || '';
    if (info.chapters?.length && !segments.length && !disabled()) hint = '章节中没有明确且可信的片头片尾，可手动标记';
    if (segments.some((s) => s.src === 'suggestion')) hint = '章节建议仅供手动跳过，可在下方开启自动跳过';
    const fpStatus = learning ? [learning.status, learning.signal].filter(Boolean).join(' · ') : '';
    if (fpStatus && !info.chapters?.length) hint = '';
    const waiting = previous ? '正在切换视频' : durationMismatch(video) ? '时长不符，暂停自动跳过' : '';
    return {
      media: media && { ...media, label: describeMedia(media) },
      fpStatus, fpAlias: media?.kind === 'video' ? fpAliases[media.id] || '' : '',
      segments, officialCount: info.segments?.length || 0,
      loading, error: info.error || '', hint: waiting || hint, waiting, seriesKey, disabled: disabled(),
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
      media, info, duration, settings, loading, fingerprints: learning?.ranges, local: marks[media?.key], series: marks[seriesKey],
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
    const ticket = ++sequence;
    loading = !!route;
    info = {};
    seriesKey = '';
    media = R.resolveMedia(route, info);
    refresh();
    if (!route) return;

    const { kind, id, page, type } = route;
    const response = await lookup({
      cmd: 'getSkip', media: { kind, id, page, type }, force,
      chapters: kind === 'video' && ['suggest', 'auto'].includes(settings.ugcChapters),
    });
    if (!alive() || ticket !== sequence || R.routeKey(route) !== R.routeKey(parseMedia(location.href))) return;
    loading = false;
    info = R.matchesRoute(route, response) ? response : { ok: false, error: '返回的剧集与当前页不匹配' };
    media = R.resolveMedia(route, info);
    if (kind === 'bangumi' && R.seasonId(info)) seriesKey = 'series:' + R.seasonId(info);
    duration = videoDuration(getVideo()) || info.duration || 0;
    refresh();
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

  function watchUrl() {
    if (href === location.href) return;
    href = location.href;
    const next = parseMedia(href);
    if (route && R.routeKey(next) === R.routeKey(route)) return;
    const op = engine.active;
    nextRequest = op?.action === 'next' && ['player', 'button'].includes(op.via)
      ? { key: media?.key, start: op.start } : null;
    // SPA 有时先改地址栏，旧视频仍在片尾。等换源、换节点或进度重置后再允许自动动作。
    previous = route && boundVideo && boundVideo.currentTime > 1 && boundVideo.currentTime >= lastPosition - 0.5
      ? { video: boundVideo, src: source, time: boundVideo.currentTime } : null;
    route = next;
    engine.reset();
    pending = null;
    duration = 0;
    recognize();
  }

  function videoDuration(video) {
    return Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : 0;
  }

  function tick() {
    if (!alive()) return dispose();
    window.__BILI_OPED_PING__ = Date.now();
    watchUrl();
    const video = getVideo();
    if (video !== boundVideo || video?.currentSrc !== source) {
      if (boundVideo) {
        engine.cancel();
        pending = null;
      }
      boundVideo = video;
      source = video?.currentSrc;
      previous = null;
      duration = videoDuration(video) || info.duration || 0;
      refresh();
    }
    if (!video) {
      syncLearning(null, true);
      return verifyNavigation(null, true);
    }
    lastPosition = video.currentTime;
    if (previous && (previous.video !== video || source !== previous.src || video.currentTime < previous.time - 0.5)) {
      previous = null;
    }
    const total = videoDuration(video);
    if (total && Math.abs(total - duration) > 0.25) {
      duration = total;
      refresh();
    }
    const mismatch = durationMismatch(video);
    verifyNavigation(video, mismatch);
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
      if (changes.marks) marks = changes.marks.newValue || {};
      if (changes.disabled) disabledMap = changes.disabled.newValue || {};
    } else return;
    refresh();
    tick();
  }

  function save(key, value, message) {
    const ticket = sequence;
    chrome.storage.local.set({ [key]: value }, () => {
      if (!alive()) return;
      if (chrome.runtime.lastError) {
        notify('保存失败，请检查扩展存储空间');
        return;
      }
      if (key === 'marks') marks = value;
      else disabledMap = value;
      refresh();
      if (ticket === sequence) notify(typeof message === 'function' ? message() : message);
    });
  }

  function canEdit() {
    watchUrl();
    if (media?.key) return true;
    notify(loading ? '正在定位当前剧集，请稍后重试' : '未定位到当前视频，无法保存标记');
    return false;
  }

  function mark(type, edge) {
    if (!canEdit()) return;
    if (previous) return notify('正在切换视频，请稍后再标记');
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
    save('marks', { ...marks, [media.key]: entry }, '已保存' + TYPE_LABEL[type] + ' ' + formatTime(from) + ' – ' + formatTime(time));
  }

  function clearMarks(type) {
    if (!canEdit()) return;
    const key = media.key;
    const next = { ...marks };
    const hasSeries = !type && seriesKey && next[seriesKey];
    if (!type || pending?.type === type) pending = null;
    if (!next[key] && !hasSeries) {
      render();
      return notify('本视频没有手动标记');
    }
    const what = type ? TYPE_LABEL[type] + ' 标记' : hasSeries
      ? (next[key] ? '手动标记和本季规则' : '本季规则') : '手动标记';
    if (type) {
      const entry = { ...next[key] };
      delete entry[type];
      if (entry.op || entry.ed) next[key] = entry;
      else delete next[key];
    } else {
      delete next[key];
      if (hasSeries) delete next[seriesKey];
    }
    engine.cancel();
    save('marks', next, () => {
      const seg = type ? segments.find((s) => s.type === type) : segments[0];
      return '已清除' + what + (seg ? '，改用' + SOURCE_LABEL[seg.src] + '数据' : '');
    });
  }

  function applyToSeries() {
    if (!canEdit() || !seriesKey || !marks[media.key]) return;
    save('marks', { ...marks, [seriesKey]: { ...marks[media.key] } }, '已套用到本季全部剧集');
  }

  function restore() {
    if (!canEdit() || !legacyKey()) return;
    save('marks', { ...marks, [media.key]: { ...marks[legacyKey()] } }, '旧标记已复制到本集');
  }

  function toggleDisabled() {
    if (!canEdit()) return;
    engine.cancel();
    const off = !disabled();
    const next = { ...disabledMap };
    if (off) next[media.key] = true;
    else delete next[media.key];
    save('disabled', next, off ? '本视频已禁用 OP/ED 跳过' : '已恢复本视频的 OP/ED 跳过');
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

  function togglePanel() {
    collapsed = !collapsed;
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
    switch (msg?.cmd) {
      case 'getState': respond({ ok: true, state: snapshot() }); return;
      case 'skip': manualSkip(msg.type === 'ed' ? 'ed' : 'op'); break;
      case 'clearMarks': clearMarks(); break;
      case 'toggleDisabled': toggleDisabled(); break;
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
      engine.clearUndo();
      stopLearning();
      refresh();
    });
    listen(window, 'pageshow', tick);
    for (const name of ['loadedmetadata', 'playing', 'timeupdate', 'seeked', 'durationchange']) {
      listen(document, name, (e) => {
        if (!(e.target instanceof HTMLVideoElement) || e.target !== getVideo()) return;
        if (name === 'loadedmetadata' || name === 'seeked') {
          // 续播事件可能早于轮询发现 pushState。先更新路由，再解除旧节点保护。
          watchUrl();
          previous = null;
        }
        tick();
      });
    }
    tick();
    timers.push(setInterval(tick, 250), setInterval(() => {
      if (settings.showPanel && !collapsed) panel.live(snapshot(), settings, pendingLabel());
    }, 500), setInterval(() => panel.relocate(), 1500));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true, signal });
  } else boot();
})();

/* content/main-world.js — 运行在页面主世界（world: MAIN）
 * 隔离世界拿不到 window.player，这里做一个 DOM 属性桥：
 *   隔离世界写 data-cmd="seek|123.4|7"，这里执行后写 data-ack="7|player"
 */
(() => {
  'use strict';
  if (window.__BILI_OPED_MAIN__) return;
  window.__BILI_OPED_MAIN__ = true;

  const HOST_ID = 'bili-oped-bridge';

  function getPlayer() {
    const candidates = [window.player, window.__bpxPlayer, window.__BiliPlayer];
    for (const p of candidates) {
      if (p && typeof p.seek === 'function') return p;
    }
    return null;
  }

  function getVideo() {
    const selectors = [
      '.bpx-player-video-wrap video',
      '#bilibili-player-video-wrap video',
      '#bilibili-player video',
      '.bpx-player-container video',
      'video',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function run(op, arg) {
    const player = getPlayer();
    const video = getVideo();

    if (op === 'seek') {
      if (player) {
        try {
          player.seek(arg);
          return 'player';
        } catch (err) {
          /* 落到原生 video */
        }
      }
      if (video) {
        try {
          video.currentTime = Math.max(0, arg);
          return 'video';
        } catch (err) {
          /* ignore */
        }
      }
      return 'none';
    }

    if (op === 'pause') {
      if (player && typeof player.pause === 'function') {
        try {
          player.pause();
          return 'player';
        } catch (err) {
          /* ignore */
        }
      }
      if (video) {
        try {
          video.pause();
          return 'video';
        } catch (err) {
          /* ignore */
        }
      }
      return 'none';
    }

    if (op === 'next') {
      if (player && typeof player.next === 'function') {
        try {
          player.next();
          return 'player';
        } catch (err) {
          /* ignore */
        }
      }
      const nextBtn = document.querySelector('.bpx-player-ctrl-next, .bilibili-player-video-btn-next');
      if (nextBtn) {
        try {
          nextBtn.click();
          return 'button';
        } catch (err) {
          /* ignore */
        }
      }
      return 'none';
    }

    return 'none';
  }

  function handle(host) {
    const raw = host.getAttribute('data-cmd');
    if (!raw) return;
    const parts = raw.split('|');
    const op = parts[0];
    const arg = Number(parts[1]);
    const nonce = parts[2] || '';
    if (op !== 'seek' && op !== 'pause' && op !== 'next') return;
    const via = run(op, Number.isFinite(arg) ? arg : 0);
    host.setAttribute('data-ack', `${nonce}|${via}`);
  }

  function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (host) return host;
    const parent = document.documentElement || document.body;
    if (!parent) return null;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.display = 'none';
    parent.appendChild(host);
    new MutationObserver(() => handle(host)).observe(host, {
      attributes: true,
      attributeFilter: ['data-cmd'],
    });
    return host;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureHost, { once: true });
  } else {
    ensureHost();
  }

  // 站点是 SPA，桥节点可能被清掉，定期补回来
  setInterval(ensureHost, 3000);
})();

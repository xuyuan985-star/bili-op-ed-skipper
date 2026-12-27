/* MAIN 世界只负责一次同步命令。回执表示已提交，不代表播放进度已经变化。 */
(() => {
  'use strict';

  const eventName = 'bili-oped-command-v2';
  if (window.__BILI_OPED_MAIN__ === eventName) return;
  window.__BILI_OPED_MAIN__ = eventName;

  // 升级时脱离旧脚本挂在节点上的异步观察者，防止一条命令被执行两次。
  document.getElementById('bili-oped-bridge')?.remove();

  function submit(op, time) {
    const players = [window.player, window.__bpxPlayer, window.__BiliPlayer];
    const player = players.find((p) => typeof p?.[op] === 'function');
    if (player) {
      try {
        const result = op === 'seek' ? player.seek(time) : player[op]();
        if (result === false) return 'none';
        result?.catch?.(() => {}); // 实际结果由隔离世界核实
        return 'player';
      } catch {
        return 'none';
      }
    }
    if (op === 'next') {
      const btn = document.querySelector('.bpx-player-ctrl-next, .bilibili-player-video-btn-next');
      if (btn && !btn.matches(':disabled, [disabled], [aria-disabled="true"], .disabled, .bpx-state-disabled')) {
        btn.click();
        return 'button';
      }
    }
    return 'none';
  }

  document.addEventListener(eventName, (event) => {
    const node = event.target;
    if (node?.id !== 'bili-oped-bridge') return;
    const [op, raw, token] = (node.getAttribute('data-cmd') || '').split('|');
    const time = Number(raw);
    if (!['seek', 'pause', 'next'].includes(op) || !Number.isFinite(time) || time < 0 || !token) return;
    node.setAttribute('data-ack', token + '|' + submit(op, time));
  }, true);
})();

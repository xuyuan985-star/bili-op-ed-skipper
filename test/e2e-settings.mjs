// test/e2e-settings.mjs — 「改设置要刷新页面才生效」回归测试
// 全程不刷新页面，只在弹窗页面里改 chrome.storage.sync，看内容脚本是否立刻响应
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findBrowser, debugPort, locateExtension } from './lib/browser.mjs';

const EDGE = findBrowser();
const EXT_DIR = process.env.BILI_OPED_EXT_DIR || fileURLToPath(new URL('..', import.meta.url));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-oped-settings-profile-'));
let PORT;
const PAGE_URL = process.argv[2] || 'https://www.bilibili.com/bangumi/play/ep113829';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(name, cond, extra = '') {
  if (cond) console.log(`  [PASS] ${name}${extra ? ` → ${extra}` : ''}`);
  else {
    failures++;
    console.log(`  [FAIL] ${name}${extra ? ` → ${extra}` : ''}`);
  }
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {}
}

async function waitFor(fn, timeoutMs, interval = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {}
    await sleep(interval);
  }
  return null;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    ws.addEventListener('open', () =>
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close: () => ws.close(),
      }),
    );
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
  });
}

async function evaluate(client, expression) {
  const res = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res && res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate failed');
  return res && res.result ? res.result.value : undefined;
}

const VIDEO_TIME = `(() => {
  const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
  return v ? Math.round(v.currentTime * 10) / 10 : -1;
})()`;

const child = spawn(
  EDGE,
  [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--remote-debugging-port=0`,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let closed = false;
async function shutdown() {
  if (closed) return;
  closed = true;
  try {
    if (!PORT) throw new Error('调试端口尚未建立');
    const version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json());
    const browser = await connect(version.webSocketDebuggerUrl);
    await browser.send('Browser.close');
    browser.close();
  } catch (err) {}
  try {
    child.kill();
  } catch (err) {}
  await sleep(1200);
  rmrf(PROFILE);
}

try {
  PORT = await debugPort(PROFILE, child);
  const version = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return res.ok ? res.json() : null;
    } catch (err) {
      return null;
    }
  }, 25000, 500);
  if (!version) throw new Error('CDP 未就绪');

  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Page.navigate', { url: PAGE_URL });

  console.log(`\n== 打开 ${PAGE_URL}（全程不刷新） ==`);
  const injected = await waitFor(
    async () => (await evaluate(client, "!!document.getElementById('bili-oped-host')")) || null,
    40000,
    500,
  );
  check('内容脚本注入', injected === true);
  await waitFor(async () => {
    const t = await evaluate(
      client,
      `(() => {
        const host = document.getElementById('bili-oped-host');
        if (!host || !host.shadowRoot) return '';
        const el = host.shadowRoot.getElementById('range-op');
        return el ? el.textContent.trim() : '';
      })()`,
    );
    return /官方/.test(t || '') ? t : null;
  }, 25000, 500);

  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const ext = await locateExtension(list, EXT_DIR, connect, evaluate);
  const extId = ext ? new URL(ext.url).host : '';
  const popup = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, {
    method: 'PUT',
  }).then((r) => r.json());
  const popupClient = await connect(popup.webSocketDebuggerUrl);
  await popupClient.send('Runtime.enable');
  await sleep(600);
  check('拿到扩展 ID', !!extId, extId);

  const setSettings = (obj) =>
    evaluate(popupClient, `chrome.storage.sync.set(${JSON.stringify(obj)}).then(() => 'ok')`);
  const videoTabId = () =>
    evaluate(
      popupClient,
      `chrome.tabs.query({}).then((tabs) => {
        const t = tabs.find((x) => (x.url || '').includes('${new URL(PAGE_URL).pathname}'));
        return t ? t.id : null;
      })`,
    );
  const panelCardDisplay = () =>
    evaluate(
      client,
      `(() => {
        const host = document.getElementById('bili-oped-host');
        if (!host || !host.shadowRoot) return 'no-host';
        const card = host.shadowRoot.getElementById('card');
        return card ? getComputedStyle(card).display : 'no-card';
      })()`,
    );

  // ---------- 1. showPanel 立即生效 ----------
  console.log('\n== 1. 关掉「播放器悬浮面板」（不刷新） ==');
  await setSettings({ showPanel: false });
  await sleep(700);
  const hidden = await panelCardDisplay();
  check('面板立刻隐藏', hidden === 'none', String(hidden));
  await setSettings({ showPanel: true });
  await sleep(700);
  const shown = await panelCardDisplay();
  check('面板立刻恢复', shown === 'block', String(shown));

  // ---------- 2. autoSkipOp 立即生效 ----------
  console.log('\n== 2. 关掉「自动跳过 OP」（不刷新） ==');
  await setSettings({ autoSkipOp: false });
  await sleep(700);
  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      // 暂停时不再触发自动动作，须在播放状态下验证开关。
      v.muted = true;
      v.play().catch(() => {});
      v.currentTime = 140;
    })()`,
  );
  await sleep(1500);
  const stayed = await evaluate(client, VIDEO_TIME);
  check('关闭后进入 OP 区间不跳', stayed >= 130 && stayed < 200, String(stayed));

  console.log('\n== 3. 重新打开「自动跳过 OP」 ==');
  await setSettings({ autoSkipOp: true });
  await sleep(700);
  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      v.currentTime = 140;
    })()`,
  );
  const skipped = await waitFor(async () => {
    const t = await evaluate(client, VIDEO_TIME);
    return t > 225 ? t : null;
  }, 6000, 300);
  check('打开后立刻恢复自动跳过', skipped !== null, String(skipped));

  // ---------- 4. delaySec 立即生效（用 ED 段，OP 段本轮已经跳过了） ----------
  console.log('\n== 4. 延迟触发 5 秒（不刷新，用 ED 段） ==');
  await setSettings({ delaySec: 5 });
  await sleep(700);
  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      // 暂停时不再触发自动动作，须在播放状态下验证开关。
      v.muted = true;
      v.play().catch(() => {});
      v.currentTime = 1341; // ED 从 1340 开始，延迟 5 秒 → 1345 之前不该跳
    })()`,
  );
  await sleep(1500);
  const beforeDelay = await evaluate(client, VIDEO_TIME);
  check('延迟未到时不跳', beforeDelay >= 1335 && beforeDelay < 1345, String(beforeDelay));

  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      v.currentTime = 1346; // 已过 1340+5，应立刻跳走
    })()`,
  );
  const afterDelay = await waitFor(async () => {
    const t = await evaluate(client, VIDEO_TIME);
    return t > 1425 ? t : null;
  }, 9000, 400);
  check('延迟到点后跳走', afterDelay !== null, String(afterDelay));

  // ---------- 5. 总开关：面板立刻显示「已暂停」并变暗 ----------
  console.log('\n== 5. 总开关（不刷新） ==');
  await setSettings({ delaySec: 0, enabled: false });
  await sleep(800);
  const pausedUi = await evaluate(
    client,
    `(() => {
      const host = document.getElementById('bili-oped-host');
      const root = host && host.shadowRoot;
      if (!root) return null;
      return {
        status: (root.getElementById('status').textContent || '').trim(),
        off: root.getElementById('card').classList.contains('off'),
      };
    })()`,
  );
  check('状态行显示「已暂停」', /已暂停/.test((pausedUi && pausedUi.status) || ''), pausedUi && pausedUi.status);
  check('面板变暗提示已暂停', !!(pausedUi && pausedUi.off), JSON.stringify(pausedUi));

  await setSettings({ enabled: true });
  await sleep(800);
  const resumedUi = await evaluate(
    client,
    `(() => {
      const root = document.getElementById('bili-oped-host').shadowRoot;
      return {
        status: (root.getElementById('status').textContent || '').trim(),
        off: root.getElementById('card').classList.contains('off'),
      };
    })()`,
  );
  check('打开后恢复', !/已暂停/.test((resumedUi && resumedUi.status) || '') && !(resumedUi && resumedUi.off), JSON.stringify(resumedUi));

  // ---------- 6. 旧实例残留（扩展重载后上下文失效）→ 心跳过期 + 补注入 ----------
  console.log('\n== 6. 旧实例残留时补注入（不刷新） ==');
  const tabId = await videoTabId();
  check('找到视频标签页', !!tabId, String(tabId));
  // 让当前实例退场，留下「标记还在、心跳不再更新」的状态，等价于扩展重载后的旧脚本
  await evaluate(
    popupClient,
    `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => { window.__BILI_OPED_GEN__ = 999; } }).then(() => 'ok')`,
  );
  await sleep(900);
  const hostGone = await evaluate(client, `document.querySelectorAll('#bili-oped-host').length`);
  check('旧实例已自毁（面板被移除）', hostGone === 0, String(hostGone));

  await sleep(4600); // 等心跳过期
  const reinj = await evaluate(popupClient, `chrome.runtime.sendMessage({ cmd: 'ensureInjected', tabId: ${tabId} })`);
  check('心跳过期后判定为未注入并补注入', !!(reinj && reinj.ok && reinj.injected), JSON.stringify(reinj));

  const rebuilt = await waitFor(async () => {
    const info = await evaluate(
      client,
      `(() => {
        const hosts = document.querySelectorAll('#bili-oped-host');
        if (hosts.length !== 1 || !hosts[0].shadowRoot) return null;
        const el = hosts[0].shadowRoot.getElementById('range-op');
        return { hosts: hosts.length, op: el ? el.textContent.trim() : '' };
      })()`,
    );
    return info && /官方/.test(info.op) ? info : null;
  }, 12000, 500);
  check('补注入后只有一个面板且识别正常', !!rebuilt, JSON.stringify(rebuilt));

  // 重建后的实例照样能即时吃设置
  await setSettings({ autoSkipOp: false });
  await sleep(700);
  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      // 暂停时不再触发自动动作，须在播放状态下验证开关。
      v.muted = true;
      v.play().catch(() => {});
      v.currentTime = 140;
    })()`,
  );
  await sleep(1400);
  const rebuiltTime = await evaluate(client, VIDEO_TIME);
  check('重建后的实例仍能即时响应设置', rebuiltTime >= 130 && rebuiltTime < 200, String(rebuiltTime));
  await setSettings({ autoSkipOp: true, delaySec: 0, enabled: true });

  popupClient.close();
  client.close();
} catch (err) {
  failures++;
  console.log('\n[异常]', (err && err.stack) || err);
} finally {
  await shutdown();
}

console.log(`\n===== 设置即时生效用例 ${failures === 0 ? '全部通过' : `${failures} 项失败`} =====`);
process.exit(failures ? 1 : 0);

// test/e2e-late.mjs — 复现并验证「页面先打开、扩展后加载」的场景
// 1) 不带扩展启动 Edge，打开番剧页并等视频完全加载
// 2) 运行时用 CDP Extensions.loadUnpacked 装入扩展（等价于用户刚装好扩展）
// 3) 不刷新页面，检查面板是否自动出现、是否识别到官方 OP/ED
// 4) 再验证后台 ensureInjected 消息（弹窗用的同一条路径）

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findBrowser, debugPort, locateExtension } from './lib/browser.mjs';

const EDGE = findBrowser();
const EXT_DIR = process.env.BILI_OPED_EXT_DIR || fileURLToPath(new URL('..', import.meta.url));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-oped-late-profile-'));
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
  } catch (err) {
    /* ignore */
  }
}

async function waitFor(fn, timeoutMs, interval = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      /* retry */
    }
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

const child = spawn(
  EDGE,
  [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=0`,
    '--enable-unsafe-extension-debugging',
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
  } catch (err) {
    /* ignore */
  }
  try {
    child.kill();
  } catch (err) {
    /* ignore */
  }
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
  console.log('Edge:', version.Browser);

  // ---------- 1. 先打开页面，等视频完全加载 ----------
  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Page.navigate', { url: PAGE_URL });

  console.log(`\n== 打开 ${PAGE_URL}，等视频加载完成 ==`);
  const ready = await waitFor(async () => {
    const info = await evaluate(
      client,
      `(() => {
        const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
        return v ? { rs: v.readyState, d: Math.round(v.duration || 0) } : null;
      })()`,
    );
    return info && info.rs >= 2 && info.d > 0 ? info : null;
  }, 45000, 500);
  check('视频已加载完成（readyState ≥ 2 且有时长）', !!ready, JSON.stringify(ready));

  const before = await evaluate(client, "!!document.getElementById('bili-oped-host')");
  check('装扩展之前页面上没有面板', before === false, String(before));

  // ---------- 2. 运行时装入扩展 ----------
  console.log('\n== 运行时装入扩展（等价于用户刚安装） ==');
  const browser = await connect(version.webSocketDebuggerUrl);
  let extId = '';
  try {
    const loaded = await browser.send('Extensions.loadUnpacked', { path: EXT_DIR });
    extId = (loaded && loaded.id) || '';
    check('Extensions.loadUnpacked 成功', !!extId, JSON.stringify(loaded));
  } catch (err) {
    check('Extensions.loadUnpacked 成功', false, String(err).slice(0, 220));
  }
  browser.close();

  if (!extId) throw new Error('无法在运行时装入扩展，后续用例跳过');

  // ---------- 3. 不刷新，等面板自己出现 ----------
  console.log('\n== 不刷新页面，等后台补注入 ==');
  const injected = await waitFor(async () => {
    const found = await evaluate(client, "!!document.getElementById('bili-oped-host')");
    return found ? true : null;
  }, 25000, 500);
  check('已打开的标签页被补注入（无需刷新）', injected === true);

  if (injected) {
    const panel = await waitFor(async () => {
      const text = await evaluate(
        client,
        `(() => {
          const host = document.getElementById('bili-oped-host');
          if (!host || !host.shadowRoot) return null;
          const el = host.shadowRoot.getElementById('range-op');
          return el ? (el.textContent || '').trim() : null;
        })()`,
      );
      return text && /官方/.test(text) ? text : null;
    }, 20000, 500);
    check('面板识别到官方 OP 区间', !!panel, String(panel));
    check('OP 区间是 02:12 – 03:51', /02:12.*03:51/.test(panel || ''), String(panel));

    // 已加载的视频照样能被跳过
    const after = await waitFor(
      async () => {
        const t = await evaluate(
          client,
          `(() => {
            const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
            if (!v) return -1;
            if (v.currentTime < 100) { v.muted = true; try { v.play(); } catch (e) {} v.currentTime = 140; }
            return v.currentTime;
          })()`,
        );
        return t > 225 ? t : null;
      },
      12000,
      400,
    );
    check('已加载的视频进入 OP 区间后被跳过', after !== null && after > 225, String(after));
  }

  // ---------- 4. 弹窗调用的 ensureInjected 消息路径 ----------
  console.log('\n== 验证 ensureInjected 消息（弹窗路径） ==');
  const swTargets = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const sw = await locateExtension(swTargets, EXT_DIR, connect, evaluate);
  check('找到扩展 service worker', !!sw, sw ? sw.url : 'not found');

  if (sw) {
    // 首页不在 manifest.matches 里，天然没有内容脚本
    const home = await fetch(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/`, { method: 'PUT' }).then((r) =>
      r.json(),
    );
    const homeClient = await connect(home.webSocketDebuggerUrl);
    await homeClient.send('Runtime.enable');
    await waitFor(
      async () => {
        const state = await evaluate(homeClient, 'document.readyState');
        return state === 'complete' ? state : null;
      },
      30000,
      500,
    );
    await sleep(1500);
    const homeHasPanel = await evaluate(homeClient, "!!document.getElementById('bili-oped-host')");
    check('首页（不在 matches 里）没有内容脚本', homeHasPanel === false, String(homeHasPanel));

    // 从扩展页面（等同弹窗）发 ensureInjected，走真实消息通道
    const popup = await fetch(
      `http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`,
      { method: 'PUT' },
    ).then((r) => r.json());
    const popupClient = await connect(popup.webSocketDebuggerUrl);
    await popupClient.send('Runtime.enable');
    await sleep(800);

    const result = await evaluate(
      popupClient,
      `(async () => {
        const tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/' });
        const tab = tabs.find((t) => (t.url || '') === 'https://www.bilibili.com/') || tabs[0];
        if (!tab) return { ok: false, error: 'no tab' };
        const resp = await chrome.runtime.sendMessage({ cmd: 'ensureInjected', tabId: tab.id });
        return { ok: true, tabId: tab.id, resp };
      })()`,
    );
    console.log('  ', JSON.stringify(result));
    check(
      'ensureInjected 回报已注入',
      !!(result && result.ok && result.resp && result.resp.injected),
      JSON.stringify(result),
    );

    const homePanel = await waitFor(async () => {
      const found = await evaluate(homeClient, "!!document.getElementById('bili-oped-host')");
      return found ? true : null;
    }, 12000, 400);
    check('首页被 ensureInjected 注入出面板', homePanel === true);
    popupClient.close();
    homeClient.close();
  }

  client.close();
} catch (err) {
  failures++;
  console.log('\n[异常]', (err && err.stack) || err);
} finally {
  await shutdown();
}

console.log(`\n===== 补注入用例 ${failures === 0 ? '全部通过' : `${failures} 项失败`} =====`);
process.exit(failures ? 1 : 0);

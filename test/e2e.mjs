// test/e2e.mjs — 真机验证：把扩展装进独立的 Edge 实例，打开真实番剧页，检查面板与自动跳过
// 用法：node test/e2e.mjs [url]

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findBrowser, debugPort, locateExtension } from './lib/browser.mjs';

const EDGE = findBrowser();
// 默认测工程目录；设 BILI_OPED_EXT_DIR 可以测解压后的 zip 包
const EXT_DIR = process.env.BILI_OPED_EXT_DIR || fileURLToPath(new URL('..', import.meta.url));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-oped-e2e-profile-'));
let PORT;
const TARGET_URL = process.argv[2] || 'https://www.bilibili.com/bangumi/play/ep113829';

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
    const events = [];
    ws.addEventListener('open', () => {
      resolve({
        ws,
        events,
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++seq;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try {
            ws.close();
          } catch (err) {
            /* ignore */
          }
        },
      });
    });
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      } else if (msg.method) {
        events.push(msg);
        if (msg.method === 'Runtime.consoleAPICalled') {
          const text = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
          if (text) console.log(`    [page] ${text}`);
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          console.log(`    [page error] ${msg.params.exceptionDetails.text}`);
        }
      }
    });
  });
}

async function evaluate(client, expression) {
  const res = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res && res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate failed');
  return res && res.result ? res.result.value : undefined;
}

/* ------------------------------ 启动浏览器 ------------------------------ */
console.log('== 启动独立 Edge 实例 ==');
console.log('扩展目录：', EXT_DIR);

const child = spawn(
  EDGE,
  [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--remote-debugging-port=0`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--mute-audio',
    'about:blank',
  ],
  { detached: false, stdio: 'ignore' }
);

child.on('exit', (code) => console.log(`  (浏览器进程退出 code=${code})`));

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

process.on('SIGINT', async () => {
  await shutdown();
  process.exit(1);
});

try {
  PORT = await debugPort(PROFILE, child);
  const version = await waitFor(
    async () => {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return res.ok ? res.json() : null;
    },
    25000,
    500,
  );
  if (!version) throw new Error('CDP 端口未就绪');
  console.log('  Edge:', version['Browser']);
  console.log('  V8:', version['V8-Version']);

  const targets = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const hasExtensionTarget = targets.some((t) => String(t.url || '').startsWith('chrome-extension://'));
  console.log('  已加载扩展目标:', hasExtensionTarget ? '是' : '否（可能按需唤醒）');

  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) =>
    r.json(),
  );
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Log.enable');

  console.log(`\n== 打开 ${TARGET_URL} ==`);
  await client.send('Page.navigate', { url: TARGET_URL });

  const ready = await waitFor(
    async () => {
      const state = await evaluate(client, 'document.readyState');
      return state === 'complete' ? state : null;
    },
    40000,
    500,
  );
  check('页面加载完成', ready === 'complete', String(ready));

  const injected = await waitFor(async () => {
    const found = await evaluate(client, "!!document.getElementById('bili-oped-host')");
    return found ? true : null;
  }, 30000, 500);
  check('内容脚本注入并挂载面板', injected === true);

  if (!injected) {
    console.log('  扩展未注入，尝试用 CDP Extensions.loadUnpacked 手动加载…');
    const browser = await connect(version.webSocketDebuggerUrl);
    try {
      const loaded = await browser.send('Extensions.loadUnpacked', { path: EXT_DIR });
      console.log('  loadUnpacked →', JSON.stringify(loaded));
    } catch (err) {
      console.log('  loadUnpacked 失败：', String(err).slice(0, 200));
    }
    browser.close();
    await client.send('Page.reload', { ignoreCache: true });
    const again = await waitFor(
      async () => (await evaluate(client, "!!document.getElementById('bili-oped-host')")) || null,
      25000,
      600,
    );
    check('手动加载后注入成功', again === true);
  }

  console.log('\n== 面板内容 ==');
  const panel = await evaluate(
    client,
    `(() => {
      const host = document.getElementById('bili-oped-host');
      if (!host || !host.shadowRoot) return { ok: false };
      const pick = (id) => {
        const el = host.shadowRoot.getElementById(id);
        return el ? (el.textContent || '').trim() : null;
      };
      return {
        ok: true,
        op: pick('range-op'),
        ed: pick('range-ed'),
        status: pick('status'),
        title: pick('card') === null,
        markButtons: host.shadowRoot.querySelectorAll('[data-mark]').length,
      };
    })()`,
  );
  console.log('  ', JSON.stringify(panel));
  check('面板存在', panel && panel.ok === true);
  check('OP 行显示官方区间 02:12 – 03:51', /02:12.*03:51.*官方/.test(panel.op || ''), panel.op);
  check('ED 行显示官方区间 22:20 – 23:49', /22:20.*23:49.*官方/.test(panel.ed || ''), panel.ed);
  check('四个手动标记按钮', (panel.markButtons || 0) === 4, String(panel.markButtons));

  console.log('\n== 自动跳过（把播放位置塞进 OP 区间） ==');
  const videoInfo = await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      if (!v) return { has: false };
      v.muted = true;
      try { v.play(); } catch (e) {}
      v.currentTime = 140;
      return { has: true, duration: v.duration, before: v.currentTime };
    })()`,
  );
  console.log('  ', JSON.stringify(videoInfo));
  check('页面里找到 video 元素', videoInfo && videoInfo.has === true);

  if (videoInfo && videoInfo.has) {
    const after = await waitFor(
      async () => {
        const t = await evaluate(
          client,
          `(() => {
            const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
            return v ? v.currentTime : -1;
          })()`,
        );
        return t > 225 ? t : null;
      },
      8000,
      300,
    );
    check('进入 OP 区间后被自动跳到 03:51 之后', after !== null && after >= 225, String(after));
  }

  console.log('\n== 自动跳过片尾 ==');
  let maxT = -1;
  const edDeadline = Date.now() + 14000;
  while (Date.now() < edDeadline) {
    const t = await evaluate(
      client,
      `(() => {
        const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
        if (!v) return -1;
        // 播放器可能吞掉上一次 seek，没进去就再放一次
        if (v.currentTime < 1300) { v.muted = true; try { v.play(); } catch (e) {} v.currentTime = 1345; }
        return v.currentTime;
      })()`,
    );
    maxT = Math.max(maxT, Number(t) || -1);
    if (maxT > 1425) break;
    await sleep(400);
  }
  check('进入 ED 区间后被自动跳到片尾结束', maxT > 1425, `观察到的最大播放位置 ${maxT}`);

  console.log('\n== 手动标记 ==');
  const markResult = await evaluate(
    client,
    `(async () => {
      const host = document.getElementById('bili-oped-host');
      const root = host.shadowRoot;
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      if (!v) return { ok: false, reason: 'no video' };
      v.currentTime = 300;
      root.querySelector('[data-mark="op-from"]').click();
      await new Promise((r) => setTimeout(r, 150));
      v.currentTime = 312;
      root.querySelector('[data-mark="op-to"]').click();
      await new Promise((r) => setTimeout(r, 600));
      return {
        ok: true,
        op: (root.getElementById('range-op').textContent || '').trim(),
        status: (root.getElementById('status').textContent || '').trim(),
      };
    })()`,
  );
  console.log('  ', JSON.stringify(markResult));
  check('标记后 OP 行切换为我的标记', /05:00.*05:12.*我的标记/.test((markResult && markResult.op) || ''), markResult && markResult.op);

  console.log('\n== 刷新后仍然生效（持久化） ==');
  await client.send('Page.reload', { ignoreCache: false });
  const persisted = await waitFor(
    async () => {
      const text = await evaluate(
        client,
        `(() => {
          const host = document.getElementById('bili-oped-host');
          if (!host || !host.shadowRoot) return '';
          const el = host.shadowRoot.getElementById('range-op');
          return el ? (el.textContent || '').trim() : '';
        })()`,
      );
      return /我的标记/.test(text || '') ? text : null;
    },
    30000,
    600,
  );
  check('刷新后手动标记仍在', persisted !== null, String(persisted));

  console.log('\n== 弹窗页面渲染 ==');
  const list2 = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const ext = await locateExtension(list2, EXT_DIR, connect, evaluate);
  const extId = ext ? new URL(ext.url).host : '';
  check('拿到扩展 ID（本扩展的 service worker）', !!extId, extId);

  if (extId) {
    const popupTarget = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, {
      method: 'PUT',
    }).then((r) => r.json());
    const popupClient = await connect(popupTarget.webSocketDebuggerUrl);
    await popupClient.send('Runtime.enable');
    await sleep(1200);
    const popup = await evaluate(
      popupClient,
      `(() => {
        const q = (id) => document.getElementById(id);
        return {
          title: document.title,
          tabs: document.querySelectorAll('[role=tab]').length,
          hasData: !!q('btn-import') && !!q('btn-export'),
          enabled: q('enabled') ? q('enabled').checked : null,
          markCount: q('mark-count') ? q('mark-count').textContent : null,
          media: q('state-media') ? q('state-media').textContent : null,
          parseLoaded: !!window.BiliOpedParse,
          styleLoaded: getComputedStyle(document.body).width,
        };
      })()`,
    );
    console.log('  ', JSON.stringify(popup));
    check('弹窗加载 lib/parse.js', popup.parseLoaded === true);
    check('弹窗渲染三个页签', popup.tabs === 3, String(popup.tabs));
    check('支持导入和导出', popup.hasData);
    check('弹窗读到了已保存的标记', /条$/.test(popup.markCount || ''), popup.markCount);
    check('弹窗使用紧凑宽度', parseFloat(popup.styleLoaded) <= 480, String(popup.styleLoaded));
    check('非视频标签页给出提示', /B 站/.test(popup.media || ''), popup.media);
    popupClient.close();
  }

  client.close();
} catch (err) {
  failures++;
  console.log('\n[异常]', (err && err.stack) || err);
} finally {
  await shutdown();
}

console.log(`\n===== E2E ${failures === 0 ? '全部通过' : `${failures} 项失败`} =====`);
process.exit(failures ? 1 : 0);

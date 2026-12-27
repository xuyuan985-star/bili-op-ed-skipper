// test/e2e-clear.mjs — 「清除标记 / 禁用本视频」回归测试
// 覆盖：面板底部「清除标记」、每行 ✕、弹窗「清除本页标记」、本视频禁用/启用
// 用法：node test/e2e-clear.mjs [url]
//   默认番剧页（有官方数据，清除后应回落到官方并明确提示）
//   传普通投稿 BV 可验证「清除后变成无区间」
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findBrowser, debugPort, locateExtension } from './lib/browser.mjs';

const EDGE = findBrowser();
const EXT_DIR = process.env.BILI_OPED_EXT_DIR || fileURLToPath(new URL('..', import.meta.url));
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-oped-clear-profile-'));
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

const PANEL_STATE = `(() => {
  const host = document.getElementById('bili-oped-host');
  if (!host || !host.shadowRoot) return null;
  const root = host.shadowRoot;
  const text = (id) => {
    const el = root.getElementById(id);
    return el ? (el.textContent || '').trim() : null;
  };
  const shown = (id) => {
    const el = root.getElementById(id);
    return el ? getComputedStyle(el).display !== 'none' : false;
  };
  const skipDisabled = (id) => {
    const el = root.getElementById(id);
    return el ? el.disabled : null;
  };
  return {
    op: text('range-op'),
    ed: text('range-ed'),
    status: text('status'),
    toast: text('toast'),
    toggleLabel: text('toggle'),
    delOpVisible: shown('del-op'),
    skipOpDisabled: skipDisabled('skip-op'),
  };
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

  console.log(`\n== 打开 ${PAGE_URL} ==`);
  const injected = await waitFor(
    async () => (await evaluate(client, "!!document.getElementById('bili-oped-host')")) || null,
    40000,
    500,
  );
  check('内容脚本注入', injected === true);
  const first = await waitFor(async () => {
    const s = await evaluate(client, PANEL_STATE);
    return s && /无区间|官方/.test(s.op || '') ? s : null;
  }, 25000, 500);
  check('面板识别出区间状态', !!first, first && first.op);
  const hasOfficial = /官方/.test((first && first.op) || '');
  console.log(`  页面有官方数据: ${hasOfficial ? '是（清除后应回落到官方）' : '否（清除后应变成无区间）'}`);

  // 弹窗页面：读 storage 真实内容 + 发消息
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const ext = await locateExtension(list, EXT_DIR, connect, evaluate);
  const extId = ext ? new URL(ext.url).host : '';
  check('拿到扩展 ID', !!extId, extId);
  const popup = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, {
    method: 'PUT',
  }).then((r) => r.json());
  const popupClient = await connect(popup.webSocketDebuggerUrl);
  await popupClient.send('Runtime.enable');
  await sleep(600);

  const readStore = () =>
    evaluate(popupClient, `chrome.storage.local.get({ marks: {}, disabled: {} })`);
  const videoTabId = () =>
    evaluate(
      popupClient,
      `chrome.tabs.query({}).then((tabs) => {
        const t = tabs.find((x) => (x.url || '').includes('${new URL(PAGE_URL).pathname}'));
        return t ? t.id : null;
      })`,
    );

  const doMark = async (from, to) => {
    await evaluate(
      client,
      `(async () => {
        const root = document.getElementById('bili-oped-host').shadowRoot;
        const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
        if (!v) return { ok: false };
        v.currentTime = ${from};
        root.querySelector('[data-mark="op-from"]').click();
        await new Promise((r) => setTimeout(r, 150));
        v.currentTime = ${to};
        root.querySelector('[data-mark="op-to"]').click();
        await new Promise((r) => setTimeout(r, 700));
        return { ok: true };
      })()`,
    );
  };

  // ---------- 路径 1：面板底部「清除标记」 ----------
  console.log('\n== 路径 1：面板底部「清除标记」 ==');
  await doMark(300, 312);
  const m1 = await evaluate(client, PANEL_STATE);
  check('标记生效', /我的标记/.test((m1 && m1.op) || ''), m1 && m1.op);
  const before1 = await readStore();
  check('storage 有 1 条标记', Object.keys(before1.marks || {}).length === 1, JSON.stringify(before1.marks));

  const cleared = await evaluate(
    client,
    `(async () => {
      const root = document.getElementById('bili-oped-host').shadowRoot;
      root.getElementById('clear').click();
      await new Promise((r) => setTimeout(r, 900));
      return ${PANEL_STATE};
    })()`,
  );
  console.log('  ', JSON.stringify(cleared));
  check('面板不再显示我的标记', !/我的标记/.test((cleared && cleared.op) || ''), cleared && cleared.op);
  check('面板显示回落结果', hasOfficial ? /官方/.test(cleared.op || '') : /无区间/.test(cleared.op || ''), cleared && cleared.op);
  check('提示语说明了结果', /已清除/.test((cleared && cleared.toast) || '') && (!hasOfficial || /官方/.test(cleared.toast || '')), cleared && cleared.toast);
  const after1 = await readStore();
  check('storage 已清空', Object.keys(after1.marks || {}).length === 0, JSON.stringify(after1.marks));

  // ---------- 路径 2：每行 ✕ ----------
  console.log('\n== 路径 2：每行 ✕ ==');
  await doMark(400, 410);
  const before2 = await evaluate(client, PANEL_STATE);
  check('再次标记生效', /我的标记/.test((before2 && before2.op) || ''), before2 && before2.op);
  check('✕ 按钮可见', !!(before2 && before2.delOpVisible));
  const afterDel = await evaluate(
    client,
    `(async () => {
      const root = document.getElementById('bili-oped-host').shadowRoot;
      root.getElementById('del-op').click();
      await new Promise((r) => setTimeout(r, 900));
      return ${PANEL_STATE};
    })()`,
  );
  console.log('  ', JSON.stringify(afterDel));
  check('点 ✕ 后不再显示我的标记', !/我的标记/.test((afterDel && afterDel.op) || ''), afterDel && afterDel.op);
  check('点 ✕ 后提示已清除', /已清除/.test((afterDel && afterDel.toast) || ''), afterDel && afterDel.toast);
  const after2 = await readStore();
  check('点 ✕ 后 storage 已清空', Object.keys(after2.marks || {}).length === 0, JSON.stringify(after2.marks));

  // ---------- 路径 3：弹窗「清除本页标记」 ----------
  console.log('\n== 路径 3：弹窗「清除本页标记」 ==');
  await doMark(500, 515);
  const before3 = await readStore();
  check('弹窗测试前有标记', Object.keys(before3.marks || {}).length === 1, JSON.stringify(before3.marks));
  const tabId = await videoTabId();
  check('找到视频标签页', !!tabId, String(tabId));
  const resp = await evaluate(
    popupClient,
    `chrome.tabs.sendMessage(${tabId}, { cmd: 'clearMarks' }).then((r) => r).catch((e) => ({ error: String(e) }))`,
  );
  console.log('   弹窗消息回执:', JSON.stringify(resp));
  await sleep(900);
  const after3 = await readStore();
  check('弹窗清除后 storage 已清空', Object.keys(after3.marks || {}).length === 0, JSON.stringify(after3.marks));
  const panel3 = await evaluate(client, PANEL_STATE);
  check('弹窗清除后面板同步', !/我的标记/.test((panel3 && panel3.op) || ''), panel3 && panel3.op);

  // ---------- 路径 4：本视频禁用 / 启用 ----------
  console.log('\n== 路径 4：本视频禁用 / 启用 ==');
  const disabled = await evaluate(
    client,
    `(async () => {
      const root = document.getElementById('bili-oped-host').shadowRoot;
      root.getElementById('toggle').click();
      await new Promise((r) => setTimeout(r, 900));
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      if (v) { try { v.pause(); } catch (e) {} v.currentTime = 140; }
      await new Promise((r) => setTimeout(r, 1500));
      return { panel: ${PANEL_STATE}, time: v ? Math.round(v.currentTime) : -1 };
    })()`,
  );
  console.log('  ', JSON.stringify(disabled));
  check('两行都显示「已禁用」', /已禁用/.test((disabled.panel && disabled.panel.op) || '') && /已禁用/.test((disabled.panel && disabled.panel.ed) || ''), `${disabled.panel && disabled.panel.op} / ${disabled.panel && disabled.panel.ed}`);
  check('跳过按钮被禁用', disabled.panel && disabled.panel.skipOpDisabled === true);
  check('按钮变成「启用」', (disabled.panel && disabled.panel.toggleLabel) === '启用', disabled.panel && disabled.panel.toggleLabel);
  check('禁用期间进入 OP 区间不再跳', disabled.time >= 0 && disabled.time < 200, String(disabled.time));
  const store4 = await readStore();
  check('storage.disabled 记录了本视频', !!store4.disabled && Object.keys(store4.disabled).length === 1, JSON.stringify(store4.disabled));

  const restored = await evaluate(
    client,
    `(async () => {
      const root = document.getElementById('bili-oped-host').shadowRoot;
      root.getElementById('toggle').click();
      await new Promise((r) => setTimeout(r, 900));
      return { panel: ${PANEL_STATE} };
    })()`,
  );
  console.log('  ', JSON.stringify(restored.panel));
  check('恢复后区间回来', !/已禁用/.test((restored.panel && restored.panel.op) || ''), restored.panel && restored.panel.op);
  check('按钮变回「禁用」', (restored.panel && restored.panel.toggleLabel) === '禁用', restored.panel && restored.panel.toggleLabel);
  const store5 = await readStore();
  check('storage.disabled 已清空', !store5.disabled || Object.keys(store5.disabled).length === 0, JSON.stringify(store5.disabled));

  popupClient.close();
  client.close();
} catch (err) {
  failures++;
  console.log('\n[异常]', (err && err.stack) || err);
} finally {
  await shutdown();
}

console.log(`\n===== 清除/禁用用例 ${failures === 0 ? '全部通过' : `${failures} 项失败`} =====`);
process.exit(failures ? 1 : 0);

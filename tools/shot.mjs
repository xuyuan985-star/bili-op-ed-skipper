// tools/shot.mjs — 截取面板与弹窗的真实渲染效果（用于交付预览）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { findBrowser, debugPort, locateExtension } from '../test/lib/browser.mjs';

const EDGE = findBrowser();
const EXT_DIR = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = path.join(EXT_DIR, 'shots');
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-oped-shot-profile-'));
let PORT;
const PAGE_URL = process.argv[2] || 'https://www.bilibili.com/bangumi/play/ep113829';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT_DIR, { recursive: true });

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {}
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
  return res && res.result ? res.result.value : undefined;
}

async function shoot(client, file, clip) {
  const res = await client.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
  });
  fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
  console.log('  已保存', file);
}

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
    '--window-size=1600,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

try {
  PORT = await debugPort(PROFILE, child);
  let version = null;
  for (let i = 0; i < 60 && !version; i++) {
    try {
      version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => (r.ok ? r.json() : null));
    } catch (e) {}
    if (!version) await sleep(500);
  }
  if (!version) throw new Error('CDP 未就绪');

  const page = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1600,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await client.send('Page.navigate', { url: PAGE_URL });

  for (let i = 0; i < 80; i++) {
    const has = await evaluate(client, "!!document.getElementById('bili-oped-host')");
    if (has) break;
    await sleep(500);
  }
  await sleep(2500);

  // 把播放位置塞进 OP 区间，触发一次自动跳过，顺便让 toast 出现在截图里
  await evaluate(
    client,
    `(() => {
      const v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
      if (v) { v.muted = true; try { v.play(); } catch (e) {} v.currentTime = 140; }
    })()`,
  );
  await sleep(700);

  const rect = await evaluate(
    client,
    `(() => {
      const host = document.getElementById('bili-oped-host');
      if (!host) return null;
      const r = host.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`,
  );
  console.log('  面板 rect:', JSON.stringify(rect));

  await shoot(client, path.join(OUT_DIR, 'player-panel.png'), { x: 0, y: 0, width: 1600, height: 900, scale: 1 });
  if (rect && rect.width > 0) {
    await shoot(client, path.join(OUT_DIR, 'panel-closeup.png'), {
      x: Math.max(0, rect.x - 90),
      y: Math.max(0, rect.y - 46),
      width: rect.width + 110,
      height: rect.height + 60,
      scale: 3,
    });
  }

  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const ext = await locateExtension(list, EXT_DIR, connect, evaluate);
  if (ext) {
    const extId = new URL(ext.url).host;
    const popupUrl = `chrome-extension://${extId}/popup/popup.html`;
    console.log('  弹窗 URL:', popupUrl);
    const popup = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURI(popupUrl)}`, {
      method: 'PUT',
    }).then((r) => r.json());
    const pc = await connect(popup.webSocketDebuggerUrl);
    await pc.send('Runtime.enable');
    await sleep(600);
    const width = await evaluate(pc, 'document.body.offsetWidth');
    await pc.send('Emulation.setDeviceMetricsOverride', { width, height: 600, deviceScaleFactor: 2, mobile: false });
    for (const tab of ['skip', 'look', 'data']) {
      await evaluate(pc, 'document.getElementById("tab-btn-' + tab + '").click()');
      await sleep(200);
      const height = await evaluate(pc, 'document.body.scrollHeight');
      await shoot(pc, path.join(OUT_DIR, tab === 'skip' ? 'popup.png' : 'popup-' + tab + '.png'),
        { x: 0, y: 0, width, height });
    }
    pc.close();
  }
  client.close();
} catch (err) {
  console.error('异常', err);
  process.exitCode = 1;
} finally {
  try {
    if (!PORT) throw new Error('调试端口尚未建立');
    const version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json());
    const browser = await connect(version.webSocketDebuggerUrl);
    await browser.send('Browser.close');
    browser.close();
  } catch (e) {}
  child.kill();
  await sleep(1000);
  rmrf(PROFILE);
}

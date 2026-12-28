// test/lib/browser.mjs — 找一个可用的 Chromium 浏览器（Edge / Chrome）
// 可用环境变量 BROWSER_PATH 或 EDGE_PATH 指定，避免把本机路径写死在仓库里。
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CANDIDATES = [
  process.env.BROWSER_PATH,
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/usr/bin/google-chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function findBrowser() {
  for (const candidate of CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error('没有找到 Edge / Chrome，可用 BROWSER_PATH=<可执行文件路径> 指定');
}

// 每个测试由浏览器自行分配调试端口，避免串到另一个正在运行的配置实例。
export async function debugPort(profile, child) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode != null) throw new Error('测试浏览器提前退出');
    try {
      const file = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8');
      const [port, endpoint] = file.split(/\r?\n/);
      if (/^\d+$/.test(port) && endpoint?.startsWith('/devtools/browser/')) return Number(port);
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'EBUSY') throw err;
    }
    await sleep(150);
  }
  throw new Error('测试浏览器没有发布调试端口');
}

export async function locateExtension(targets, root, connect, evaluate) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  // 运行时返回的是本地化后的扩展名，仓库清单里保存的是消息键。
  const key = /^__MSG_(\w+)__$/.exec(manifest.name)?.[1];
  const expectedName = key ? JSON.parse(fs.readFileSync(
    path.join(root, '_locales', manifest.default_locale, 'messages.json'), 'utf8',
  ))[key].message : manifest.name;
  const matches = [];
  for (const t of targets) {
    if (t.type !== 'service_worker' || !/^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url)) continue;
    let client;
    try {
      client = await connect(t.webSocketDebuggerUrl);
      const actual = await evaluate(client, 'chrome.runtime.getManifest()');
      if (actual?.name === expectedName && actual.version === manifest.version &&
          actual.action?.default_popup === manifest.action.default_popup) matches.push(t);
    } catch {
      // 浏览器可能已停止空闲的 worker。
    } finally {
      client?.close();
    }
  }
  if (matches.length !== 1) throw new Error('无法唯一定位待测扩展（匹配数量 ' + matches.length + '）');
  return matches[0];
}

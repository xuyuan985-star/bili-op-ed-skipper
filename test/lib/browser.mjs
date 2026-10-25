// test/lib/browser.mjs — 找一个可用的 Chromium 浏览器（Edge / Chrome）
// 可用环境变量 BROWSER_PATH 或 EDGE_PATH 指定，避免把本机路径写死在仓库里。
import fs from 'node:fs';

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

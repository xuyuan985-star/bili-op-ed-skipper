// background.js — MV3 Service Worker：按请求类型访问 B 站元数据接口，补注入内容脚本。
import { fetchSkip, fetchVideoGroup } from './lib/bili-api.js';
import { editMarks, editPreference } from './lib/mark-store.js';
import { loadEnding } from './lib/ending.js';
import { loadPreview } from './lib/preview.js';
import { fingerprintRequest } from './lib/fingerprint-store.js';

// 补注入与首次注入使用同一份清单，保留各世界的依赖加载顺序。
const scripts = chrome.runtime.getManifest().content_scripts;
const MAIN_FILES = scripts.find((script) => script.world === 'MAIN').js;
const { js: ISOLATED_FILES, matches: PAGE_PATTERNS } = scripts.find(
  (script) => script.world !== 'MAIN' && script.js?.includes('content/content.js'),
);

async function isInjected(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      // 只看标记不够：扩展重载后旧脚本会留下标记但上下文已失效，
      // 用「心跳是否新鲜」判断实例是否还活着。
      func: () => {
        const ping = window.__BILI_OPED_PING__ || 0;
        return !!window.__BILI_OPED_CONTENT__ && !window.__BILI_OPED_DEAD__ && Date.now() - ping < 5000;
      },
    });
    return !!(res && res.result);
  } catch (err) {
    return false;
  }
}

/**
 * 补注入：页面在扩展安装/更新之前就已经打开时，浏览器不会给已存在的标签页
 * 注入内容脚本，表现为「视频已经加载好了，但扩展没反应，刷新才好」。
 */
async function injectInto(tabId) {
  if (!Number.isInteger(tabId)) return false;
  if (await isInjected(tabId)) return false;

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: MAIN_FILES, world: 'MAIN' });
  } catch (err) {
    // 主世界桥注入失败不致命：后面会退化成直接操作 <video>
  }

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ISOLATED_FILES });
    return true;
  } catch (err) {
    return false;
  }
}

async function injectAllOpenTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: PAGE_PATTERNS });
  } catch (err) {
    return 0;
  }
  let count = 0;
  for (const tab of tabs) {
    if (!tab || tab.id == null) continue;
    if (await injectInto(tab.id)) count += 1;
  }
  return count;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;

  if (msg.cmd === 'editMarks') {
    editMarks(msg).then(sendResponse);
    return true;
  }

  if (msg.cmd === 'editPreference') {
    editPreference(msg).then(sendResponse);
    return true;
  }

  if (msg.cmd === 'getEnding') {
    loadEnding(msg.media, msg.force === true).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }

  if (msg.cmd === 'getPreview') {
    loadPreview(msg.media).then(sendResponse);
    return true;
  }

  if (msg.cmd === 'fp') {
    fingerprintRequest(msg, sender?.tab?.id).then(sendResponse);
    return true;
  }

  if (msg.cmd === 'getSkip' || msg.cmd === 'getVideoGroup' || msg.cmd === 'prefetch') {
    (async () => {
      try {
        const force = msg.cmd !== 'prefetch' && msg.force === true;
        const result = msg.cmd === 'getVideoGroup'
          ? await fetchVideoGroup(msg.media, msg.cid, { force })
          : await fetchSkip(msg.media, { force, chapters: msg.chapters === true });
        sendResponse(msg.cmd === 'prefetch' ? { ok: result.ok && !result.partial } : result);
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true; // 异步响应
  }

  // 弹窗发现当前页没有内容脚本时调用：当场注入并回报结果
  if (msg.cmd === 'ensureInjected') {
    const tabId = Number.isInteger(msg.tabId) ? msg.tabId : sender && sender.tab ? sender.tab.id : null;
    (async () => {
      try {
        const injected = await injectInto(tabId);
        sendResponse({ ok: true, injected });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true;
  }

  if (msg.cmd === 'ping') {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return undefined;
  }

  return undefined;
});

chrome.runtime.onInstalled.addListener(() => {
  // 首次安装时把默认设置写进去，方便用户一装上就是「自动跳过」状态
  chrome.storage.sync.get('enabled', (res) => {
    if (typeof res.enabled === 'undefined') {
      chrome.storage.sync.set({ enabled: true });
    }
  });
  // 安装 / 更新时，把已经开着的 B 站标签页补上内容脚本
  injectAllOpenTabs();
});

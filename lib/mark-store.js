import './marks.js';

const M = globalThis.BiliOpedMarks;
let queue = Promise.resolve();
const stale = '标记已在其他页面变更，请刷新后重新确认';

// Chrome 存储可能重排字段。时间戳和被删除的字段也要参与比较。
function sameEntry(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameEntry(a[k], b[k]));
}

function patch(current, changes) {
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 2) throw new Error('标记变更数量无效');
  const marks = { ...current };
  const seen = new Set();
  for (const change of changes) {
    const { key, before, after } = change || {};
    if (typeof key !== 'string' || seen.has(key) || before === undefined || after === undefined) {
      throw new Error('标记变更格式错误');
    }
    seen.add(key);
    if (!sameEntry(Object.hasOwn(current, key) ? current[key] : null, before)) throw new Error(stale);
    // 删除也要校验键。备份允许迁移旧键，页面只允许直接编辑规范键。
    const parsed = M.parse(JSON.stringify({ [key]: after ?? before }));
    if (!Object.hasOwn(parsed.marks, key)) throw new Error('不能直接编辑旧标记');
    if (after === null) delete marks[key];
    else marks[key] = parsed.marks[key];
  }
  return { marks };
}

function prepare(current, msg) {
  switch (msg?.action) {
    case 'patch': return patch(current, msg.changes);
    case 'import': {
      if (typeof msg.text !== 'string') throw new Error('缺少标记备份');
      const { marks, conflicts, added, skipped } = M.plan(current, M.parse(msg.text));
      if (JSON.stringify(conflicts) !== msg.expectedConflicts) throw new Error(stale);
      return { marks, added, replaced: conflicts.length, skipped };
    }
    case 'wipe':
      if (JSON.stringify(current) !== msg.expected) throw new Error(stale);
      return { marks: {} };
    default: throw new Error('不支持的标记操作');
  }
}

async function update(msg) {
  const { marks: current } = await chrome.storage.local.get({ marks: {} });
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return { ok: false, error: '本地标记格式异常，请先备份' };
  }
  let result;
  try {
    result = prepare(current, msg);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  await chrome.storage.local.set({ marks: result.marks });
  return { ok: true, ...result };
}

// 所有标签页和弹窗共用同一条读、核对、写入队列，失败不会阻断后续请求。
export async function editMarks(msg) {
  queue = queue.then(() => update(msg)).catch(() => ({ ok: false, error: '读写标记失败，请检查存储空间后重试' }));
  return queue;
}

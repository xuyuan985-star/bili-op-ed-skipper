/* 手动标记备份。只解析数据，不访问 chrome.storage。 */
(() => {
  'use strict';

  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const id = (s) => Number.isSafeInteger(Number(s)) && Number(s) > 0;

  function mediaKey(key) {
    if (key.length > 100) throw new Error('媒体键过长');
    // 旧版带明确 epId 的 ss 链接可以无歧义地迁移成单集。
    const old = /^ss:([1-9]\d*)@([1-9]\d*)$/.exec(key);
    if (old && id(old[1]) && id(old[2])) return 'ep:' + old[2];
    // 仅凭旧 ss 键无法知道是整季还是某集，也不能按序号猜 EP。
    if (/^(?:ss:[1-9]\d*(?:@p[1-9]\d*)?|cheese:ss:[1-9]\d*)$/.test(key)) return null;
    const numbered = /^(?:ep|series|ugc|cheese:ep):([1-9]\d*)$/.exec(key);
    if (numbered && id(numbered[1])) return key;
    if (/^ugc:BV[a-zA-Z0-9]{1,64}$/.test(key)) return key;
    const course = /^cheese:ss:([1-9]\d*):p([1-9]\d*)$/.exec(key);
    if (course && id(course[1]) && id(course[2])) return key;
    const video = /^v:(?:bv[a-z0-9]{1,64}|av([1-9]\d*)):p([1-9]\d*)$/i.exec(key);
    if (video && (!video[1] || id(video[1])) && id(video[2])) return key.toLowerCase();
    throw new Error('包含不支持的媒体键，请检查备份');
  }

  function readRange(raw) {
    if (!isRecord(raw) || Object.keys(raw).some((k) => !['from', 'to', 'at'].includes(k))) {
      throw new Error('标记区间格式错误');
    }
    const { from, to, at } = raw;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from + 1 || to > Number.MAX_SAFE_INTEGER) {
      throw new Error('时间必须是非负秒数，终点需比起点晚 1 秒以上');
    }
    if (at === undefined) return { from, to };
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('标记时间戳无效');
    return { from, to, at };
  }

  function sameRange(a, b) {
    return a.from === b.from && a.to === b.to;
  }

  function parse(text) {
    if (text.length > 10 * 1024 * 1024) throw new Error('备份过大，请分批导入');
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('请粘贴完整的 JSON 备份');
    }
    if (!isRecord(data)) throw new Error('需要按媒体键保存的 JSON 对象');
    const marks = Object.create(null);
    let skipped = 0;
    for (const [rawKey, entry] of Object.entries(data)) {
      const key = mediaKey(rawKey);
      if (key === null) {
        skipped++;
        continue;
      }
      if (!isRecord(entry) || !Object.keys(entry).length) throw new Error('标记缺少 OP 或 ED 区间');
      const target = marks[key] ??= {};
      for (const [type, raw] of Object.entries(entry)) {
        if (type !== 'op' && type !== 'ed') throw new Error('只接受 op 和 ed 标记');
        const range = readRange(raw);
        if (target[type] && !sameRange(target[type], range)) throw new Error('备份中同一集存在互相冲突的区间');
        target[type] = range;
      }
    }
    if (!Object.keys(marks).length) {
      throw new Error(skipped ? '旧标记无法确定具体剧集，请先在原视频中恢复' : '没有可导入的标记');
    }
    return { marks, skipped };
  }

  // 按类型合并。只在替换已存在且起止点不同的区间时要求确认。
  function plan(current, parsed) {
    const marks = { ...current };
    let added = 0;
    const conflicts = [];
    for (const [key, entry] of Object.entries(parsed.marks)) {
      const next = { ...marks[key] };
      for (const [type, range] of Object.entries(entry)) {
        if (next[type]) {
          if (sameRange(next[type], range)) continue;
          conflicts.push([key, type, next[type], range]);
        } else {
          added++;
        }
        next[type] = range;
      }
      marks[key] = next;
    }
    return { marks, added, conflicts, skipped: parsed.skipped };
  }

  globalThis.BiliOpedMarks = { parse, plan, mediaKey };
})();

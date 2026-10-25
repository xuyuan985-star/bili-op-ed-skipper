// test/run.mjs — 离线单元测试 + 线上接口实测
// 用法：node test/run.mjs           (含线上实测)
//       node test/run.mjs --offline (只跑单元测试)

import fs from 'node:fs';
import vm from 'node:vm';
import {
  segmentsFromSkip,
  segmentsFromClipList,
  findClipList,
  fetchSkip,
} from '../lib/bili-api.js';

const OFFLINE = process.argv.includes('--offline');
let failed = 0;
let passed = 0;

function ok(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${name}`);
  } else {
    failed++;
    console.log(`  [FAIL] ${name}${extra ? ` → ${extra}` : ''}`);
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(name, a === b, `期望 ${b}，实际 ${a}`);
}

/* ---------------------- 1. lib/parse.js（vm 载入） ---------------------- */
console.log('\n== 1. lib/parse.js ==');
const source = fs.readFileSync(new URL('../lib/parse.js', import.meta.url), 'utf8');
const sandbox = { URL, console };
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const U = sandbox.BiliOpedParse;
ok('挂载到 globalThis.BiliOpedParse', !!U && typeof U.parseMedia === 'function');

const cases = [
  [
    'https://www.bilibili.com/video/BV1GJ411x7h7/?spm_id_from=333.1007.0.0',
    { kind: 'video', id: 'BV1GJ411x7h7', page: 1, key: 'v:bv1gj411x7h7:p1' },
  ],
  [
    'https://www.bilibili.com/video/BV1xx411c7mD?p=3&vd_source=abc',
    { kind: 'video', id: 'BV1xx411c7mD', page: 3, key: 'v:bv1xx411c7md:p3' },
  ],
  [
    'https://www.bilibili.com/video/av170001',
    { kind: 'video', id: 'av170001', page: 1, key: 'v:av170001:p1' },
  ],
  [
    'https://www.bilibili.com/bangumi/play/ep341309?from=search',
    { kind: 'bangumi', type: 'ep', id: '341309', page: 1, key: 'ep:341309' },
  ],
  [
    'https://www.bilibili.com/bangumi/play/ss34430',
    { kind: 'bangumi', type: 'ss', id: '34430', page: 1, key: 'ss:34430' },
  ],
  [
    'https://www.bilibili.com/list/watchlater?bvid=BV1GJ411x7h7&oid=123',
    { kind: 'video', id: 'BV1GJ411x7h7', page: 1, key: 'v:bv1gj411x7h7:p1' },
  ],
  [
    'https://www.bilibili.com/cheese/play/ep123456',
    { kind: 'cheese', type: 'ep', id: '123456', page: 1, key: 'cheese:ep:123456' },
  ],
];
for (const [href, expected] of cases) {
  eq(href.replace('https://www.bilibili.com', ''), U.parseMedia(href), expected);
}
eq('非 B 站域名 → null', U.parseMedia('https://example.com/video/BV1xx411c7mD'), null);
eq('首页 → null', U.parseMedia('https://www.bilibili.com/'), null);
eq('垃圾输入 → null', U.parseMedia('not a url'), null);

console.log('\n== 2. 时间格式化 / 区间校验 ==');
eq('0', U.formatTime(0), '00:00');
eq('65', U.formatTime(65), '01:05');
eq('3600', U.formatTime(3600), '1:00:00');
eq('3661', U.formatTime(3661), '1:01:01');
eq('-5', U.formatTime(-5), '00:00');
eq('NaN', U.formatTime(NaN), '00:00');
eq('空区间 0/0 丢弃', U.normalizeRange({ from: 0, to: 0 }, 'ed', 'official'), null);
eq('倒序区间丢弃', U.normalizeRange({ from: 10, to: 5 }, 'op', 'official'), null);
eq('字符串数字规整', U.normalizeRange({ from: '3', to: '9' }, 'op', 'official'), {
  type: 'op',
  from: 3,
  to: 9,
  src: 'official',
});

/* ------------------------- 3. 官方数据解析函数 ------------------------- */
console.log('\n== 3. segmentsFromSkip / clip_info_list ==');
eq(
  'season skip 正常两段',
  segmentsFromSkip({ op: { start: 49, end: 138 }, ed: { start: 1380, end: 1470 } }),
  [
    { type: 'op', from: 49, to: 138 },
    { type: 'ed', from: 1380, to: 1470 },
  ],
);
eq('ed 为 0/0 时只留 op', segmentsFromSkip({ ed: { start: 0, end: 0 }, op: { start: 0, end: 141 } }), [
  { type: 'op', from: 0, to: 141 },
]);
eq('skip 为空对象', segmentsFromSkip({}), []);
eq('skip 为 null', segmentsFromSkip(null), []);
eq(
  'clip_info_list 两段',
  segmentsFromClipList([
    { start: 649, end: 737, clipType: 'CLIP_TYPE_OP', toastText: '即将跳过片头' },
    { start: 1330, end: 1419, clipType: 'CLIP_TYPE_ED', toastText: '即将跳过片尾' },
  ]).map((s) => [s.type, s.from, s.to]),
  [
    ['op', 649, 737],
    ['ed', 1330, 1419],
  ],
);
eq('未知 clipType 忽略', segmentsFromClipList([{ start: 1, end: 9, clipType: 'CLIP_TYPE_XX' }]), []);
eq(
  '深度查找 clip_info_list',
  findClipList({ result: { video_info: { clip_info_list: [{ start: 1, end: 2 }] } } }),
  [{ start: 1, end: 2 }],
);

/* --------------------------- 4. 线上实测 --------------------------- */
if (OFFLINE) {
  console.log('\n== 4. 线上实测：已跳过（--offline） ==');
} else {
  console.log('\n== 4. 线上实测 ==');

  const bangumi = await fetchSkip({ kind: 'bangumi', type: 'ep', id: '2214939' });
  ok('番剧 ep2214939 请求成功', bangumi.ok === true, JSON.stringify(bangumi).slice(0, 200));
  eq(
    '官方 OP/ED 区间与接口一致',
    (bangumi.segments || []).map((s) => [s.type, s.from, s.to]),
    [
      ['op', 49, 138],
      ['ed', 1380, 1470],
    ],
  );
  eq('数据来源标记为 official', bangumi.source, 'official');
  ok('季 key 可用于「套用到本季」', /^ss:\d+$/.test(bangumi.seriesKey || ''), bangumi.seriesKey);
  ok('拿到剧集标题', typeof bangumi.title === 'string' && bangumi.title.length > 0, bangumi.title);

  const ugc = await fetchSkip({ kind: 'video', id: 'BV126nt6GE4W', page: 1 });
  ok('普通投稿请求成功', ugc.ok === true, JSON.stringify(ugc).slice(0, 160));
  eq('普通投稿没有官方 OP/ED', (ugc.segments || []).length, 0);
  ok('给出兜底提示', typeof ugc.hint === 'string' && ugc.hint.length > 0, ugc.hint);
  ok('拿到时长', Number(ugc.duration) > 0, String(ugc.duration));

  const none = await fetchSkip({ kind: 'bangumi', type: 'ep', id: '323085' });
  ok('无官方数据的番剧也能返回', none.ok === true, JSON.stringify(none).slice(0, 160));
  eq('无数据时区间为空', (none.segments || []).length, 0);

  const cheese = await fetchSkip({ kind: 'cheese', type: 'ep', id: '123' });
  ok('课程页走降级分支', cheese.ok === true && cheese.kind === 'cheese');
}

console.log(`\n===== 通过 ${passed} 项，失败 ${failed} 项 =====`);
process.exit(failed ? 1 : 0);

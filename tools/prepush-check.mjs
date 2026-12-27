#!/usr/bin/env node
// 手动检查工作区或用 --staged 检查将提交的 Git 对象，后者不读取工作区副本。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const staged = process.argv.includes('--staged');
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
const banned = /(^|\/)(?:_pkg|shots|dist|build|node_modules|__pycache__|\.env(?:\..*)?)(?:\/|$)/i;
const allowed = /^(?:(?:\.gitignore|\.gitattributes|LICENSE|\.githooks\/pre-commit)|icons\/icon(?:16|32|48|128)\.png|.+\.(?:m?js|json|html|css|md|py|ya?ml|txt))$/;
const secret = /\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|\bAKIA[A-Z\d]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const home = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+|\/(?:home|Users)\/[^/\s]+\//i;
const limit = 200 * 1024;
let failures = 0;

function problem(name, reason) {
  console.error('  ' + JSON.stringify(name) + '  ' + reason);
  failures++;
}

function entries() {
  if (staged) {
    return git('ls-files', '--stage', '-z').toString().split('\0').filter(Boolean).map(record => {
      const sep = record.indexOf('\t');
      const [mode, oid, stage] = record.slice(0, sep).split(' ');
      return { name: record.slice(sep + 1), mode, oid, stage };
    });
  }
  return git('ls-files', '-z', '--cached', '--others', '--exclude-standard')
    .toString().split('\0').filter(Boolean).map(name => ({ name }));
}

process.chdir(root);
const files = entries();
for (const { name, mode, oid, stage } of files) {
  if (process.argv.includes('--list')) console.log(JSON.stringify(name));
  if (banned.test(name) || !allowed.test(name)) {
    problem(name, '仅提交源码、文档、钩子与扩展图标');
    continue;
  }
  if (staged && (stage !== '0' || !['100644', '100755'].includes(mode))) {
    problem(name, '存在合并冲突或非常规文件');
    continue;
  }
  const stat = staged ? null : fs.lstatSync(name, { throwIfNoEntry: false });
  if (!staged && !stat?.isFile()) {
    problem(name, '工作区文件缺失或不是常规文件');
    continue;
  }
  const size = staged ? Number(git('cat-file', '-s', oid)) : stat.size;
  if (size > limit) {
    problem(name, '单个文件超过 200 KiB');
    continue;
  }
  const content = staged ? git('cat-file', 'blob', oid) : fs.readFileSync(name);
  if (name.endsWith('.png')) {
    if (!content.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) problem(name, '图标格式异常');
    continue;
  }
  if (content.includes(0)) problem(name, '发现二进制内容');
  const text = content.toString('utf8');
  if (secret.test(text)) problem(name, '疑似密钥，请确认并移除');
  if (home.test(text)) problem(name, '疑似本机用户路径');
}
console.log((staged ? '暂存区' : '工作区') + '检查了 ' + files.length + ' 个文件，发现 ' + failures + ' 个问题');
if (failures) process.exitCode = 1;

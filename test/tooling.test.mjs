import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { locateExtension, debugPort } from './lib/browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

const messages = JSON.parse(fs.readFileSync(
  path.join(root, '_locales', manifest.default_locale, 'messages.json'), 'utf8',
));
const installed = { ...manifest, name: messages.extensionName.message };

test('商店包中名称与简介均使用简体中文资源', () => {
  assert.equal(manifest.default_locale, 'zh_CN');
  assert.equal(manifest.name, '__MSG_extensionName__');
  assert.equal(manifest.description, '__MSG_extensionDescription__');
  assert.equal(installed.name, manifest.action.default_title);
  assert.ok(messages.extensionDescription.message.includes('片尾'));
  assert.ok(messages.extensionDescription.message.length <= 132);
});

function temporaryFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oped-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('调试目标按扩展名称、版本与弹窗匹配，缺失或有重名时停止', async () => {
  const target = id => ({
    type: 'service_worker', webSocketDebuggerUrl: id,
    url: 'chrome-extension://' + id.repeat(32) + '/background.js',
  });
  const one = target('a'), two = target('b'), three = target('c');
  const closed = [];
  const run = targets => locateExtension(targets, root, async id => ({
    id, close: () => closed.push(id),
  }), async ({ id }) => id === 'a' ? { ...manifest, name: '另一扩展' } :
    id === 'b' ? { ...installed, version: '0' } : installed);
  assert.equal(await run([one, two, three]), three);
  assert.deepEqual(closed, ['a', 'b', 'c']);
  await assert.rejects(run([one, two]), /匹配数量 0/);
  await assert.rejects(run([three, target('d')]), /匹配数量 2/);
});

test('调试端口只取自本次启动的浏览器配置', async t => {
  const dir = temporaryFolder(t);
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '12121\r\n/devtools/browser/test-id');
  assert.equal(await debugPort(dir, { exitCode: null }), 12121);
  await assert.rejects(debugPort(dir, { exitCode: 1 }), /提前退出/);
});

test('提交钩子检查暂存的版本，不受工作区覆盖影响', t => {
  const dir = temporaryFolder(t);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_(?:INDEX_FILE|DIR|WORK_TREE|OBJECT_DIRECTORY|COMMON_DIR)$/.test(key)) delete env[key];
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env });
  const git = (...args) => assert.equal(run('git', ...args).status, 0);
  git('init', '--quiet');
  fs.mkdirSync(path.join(dir, 'tools'));
  const script = path.join(dir, 'tools', 'prepush-check.mjs');
  fs.copyFileSync(path.join(root, 'tools', 'prepush-check.mjs'), script);
  const file = path.join(dir, 'demo.js');
  fs.writeFileSync(file, 'sk-' + 'x'.repeat(24));
  git('add', 'demo.js');
  fs.writeFileSync(file, 'ok');
  const staged = run(process.execPath, script, '--staged');
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /疑似密钥/);
  assert.equal(run(process.execPath, script).status, 0);
  git('add', 'demo.js');
  fs.writeFileSync(file, 'sk-' + 'x'.repeat(24));
  assert.equal(run(process.execPath, script, '--staged').status, 0);
  assert.equal(run(process.execPath, script).status, 1);
});

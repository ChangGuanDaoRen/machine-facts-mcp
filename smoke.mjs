#!/usr/bin/env node
// 冒烟测试：起一个服务子进程，走一遍握手 → 列小节 → 读 → 搜 → 追加，
// 并确认任何响应里都不出现数据目录的绝对路径。用完删临时目录。
//
// 运行：node smoke.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-facts-smoke-'));
const ref = path.join(root, 'references');
fs.mkdirSync(ref, { recursive: true });
fs.writeFileSync(path.join(ref, 'core.md'), [
  '# core — 示例（复核：2026-01-01）',
  '',
  '| 项 | 值 |',
  '|---|---|',
  '| 运行时 | Node 22 |',
  '',
].join('\n'), 'utf8');

const child = spawn(process.execPath, [SERVER], {
  env: { ...process.env, MACHINE_ROOT: root },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const responses = new Map();
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) responses.set(msg.id, msg);
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

let nextId = 1;
const call = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`超时：${method}`)), 5000);
  const wait = setInterval(() => {
    if (responses.has(id)) {
      clearInterval(wait);
      clearTimeout(timer);
      const msg = responses.get(id);
      responses.delete(id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  }, 10);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

const textOf = (result) => result.content[0].text;
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
};

try {
  const init = await call('initialize', { protocolVersion: '2025-11-25' });
  check('握手返回协议版本', typeof init.protocolVersion === 'string', init.protocolVersion);
  check('服务名正确', init.serverInfo?.name === 'machine-facts');

  const list = await call('tools/list');
  check('四个工具都在', list.tools.length === 4, list.tools.map((t) => t.name).join(', '));
  check('工具描述不含绝对路径', list.tools.every((t) => !t.description.includes(root)));

  const sections = JSON.parse(textOf(await call('tools/call', { name: 'machine_sections', arguments: {} })));
  check('列小节不返回数据根目录', sections.root === undefined);
  const core = sections.sections.find((s) => s.section === 'core');
  check('读出复核日期', core?.verified === '2026-01-01', core?.verified ?? '(无)');
  check('缺文件的小节标 missing', sections.sections.filter((s) => s.missing).length === sections.sections.length - 1);

  const got = JSON.parse(textOf(await call('tools/call', { name: 'machine_get', arguments: { section: 'core' } })));
  check('读整节带回正文', got.text.includes('Node 22'));
  check('读整节不返回文件路径', got.file === undefined);

  const found = JSON.parse(textOf(await call('tools/call', { name: 'machine_search', arguments: { query: 'node' } })));
  check('搜索命中一行', found.hits === 1, String(found.hits));

  const appended = JSON.parse(textOf(await call('tools/call', {
    name: 'machine_append',
    arguments: { section: 'core', fact: '冒烟测试写入的一行', source: 'smoke.mjs' },
  })));
  check('追加成功', appended.ok === true && appended.file === undefined);
  const onDisk = fs.readFileSync(path.join(ref, 'core.md'), 'utf8');
  check('追加落盘且复核日期更新', onDisk.includes('冒烟测试写入的一行') && onDisk.includes('复核：' + appended.verified));

  const bad = await call('tools/call', { name: 'machine_get', arguments: { section: 'nope' } });
  check('未知小节报错且不带路径', bad.isError === true && !textOf(bad).includes(root), textOf(bad));
} catch (error) {
  check('未抛异常', false, error.message);
} finally {
  child.kill();
  fs.rmSync(root, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok);
console.log('\n' + (checks.length - failed.length) + ' / ' + checks.length + ' 通过');
process.exit(failed.length === 0 ? 0 : 1);

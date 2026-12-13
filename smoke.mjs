#!/usr/bin/env node
// 冒烟测试：起一个服务子进程，走一遍握手 → 初始化 → 列节 → 读 → 搜 → 追加 → 去重 → 参数校验，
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
const child = spawn(process.execPath, [SERVER], {
  env: { ...process.env, MACHINE_ROOT: root },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const pending = new Map();
const raw = [];
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === '') continue;
    raw.push(line);
    const msg = JSON.parse(line);
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('超时：' + method));
    }, 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const callTool = async (name, args) => {
  const msg = await request('tools/call', { name, arguments: args });
  return msg.result;
};
const asJson = (result) => JSON.parse(result.content[0].text);

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
};

try {
  const init = (await request('initialize', { protocolVersion: '2025-11-25' })).result;
  check('握手返回协议版本', typeof init.protocolVersion === 'string', init.protocolVersion);
  check('服务名与版本', init.serverInfo.name === 'machine-facts' && init.serverInfo.version === '1.1.0');
  check('instructions 用换行分隔', init.instructions.includes('\n'));

  const tools = (await request('tools/list', {})).result.tools;
  check('五个工具都在', tools.length === 5, tools.map((t) => t.name).join(', '));
  check('工具带注解', tools.every((t) => t.annotations && typeof t.annotations.readOnlyHint === 'boolean'));
  check('工具带 outputSchema', tools.every((t) => t.outputSchema && t.outputSchema.type === 'object'));

  const empty = asJson(await callTool('machine_sections', {}));
  check('空目录时全部标记 missing', empty.missing.length === empty.sections.length);

  const created = asJson(await callTool('machine_init', {}));
  check('machine_init 建出全部小节', created.created.length === empty.sections.length, String(created.created.length));
  const again = asJson(await callTool('machine_init', {}));
  check('machine_init 幂等（第二次全跳过）', again.created.length === 0 && again.skipped.length === empty.sections.length);

  const before = asJson(await callTool('machine_get', { section: 'core' }));
  check('新建小节未复核', before.verifiedStatus === 'missing' && before.unverified === true);

  const appended = asJson(await callTool('machine_append', { section: 'core', fact: '冒烟测试写入的一行', source: 'smoke.mjs', kind: 'measured' }));
  check('追加成功', appended.appended === true && appended.already_exists === false);
  check('追加不刷新复核日期', appended.verified === null && appended.verifiedStatus === 'missing');

  const dup = asJson(await callTool('machine_append', { section: 'core', fact: '冒烟测试写入的一行', source: 'smoke.mjs', kind: 'measured' }));
  check('重复追加被识别', dup.already_exists === true && dup.appended === false);

  const after = asJson(await callTool('machine_get', { section: 'core' }));
  check('正文里有追加行', after.text.includes('[measured] 冒烟测试写入的一行'));
  check('modified 是文件修改时间', typeof after.modified === 'string' && after.modified.includes('T'));

  const found = asJson(await callTool('machine_search', { query: '冒烟测试' }));
  check('搜索命中一行', found.hits === 1 && found.returned === 1 && found.truncated === false);

  const newline = await callTool('machine_append', { section: 'core', fact: '第一行\n第二行', source: 'x' });
  check('换行被拒绝', newline.isError === true && newline.content[0].text.includes('换行'));

  const noSource = await callTool('machine_append', { section: 'core', fact: '没有来源' });
  check('缺 source 被拒绝', noSource.isError === true);

  const badSection = await callTool('machine_get', { section: 'nope' });
  check('未知小节报错', badSection.isError === true && badSection.content[0].text.includes('未知小节'));

  const nextRaw = async (before) => {
    for (let i = 0; i < 100; i += 1) {
      if (raw.length > before) return JSON.parse(raw[before]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('等不到响应');
  };
  let sawAt = raw.length;
  child.stdin.write('{not json}\n');
  check('坏 JSON 返回 -32700', (await nextRaw(sawAt)).error?.code === -32700);

  sawAt = raw.length;
  child.stdin.write('null\n');
  check('null 消息返回 -32600', (await nextRaw(sawAt)).error?.code === -32600);

  const leaked = raw.filter((line) => line.includes(root));
  check('响应里不出现数据目录', leaked.length === 0, leaked.length ? leaked[0].slice(0, 80) : '');
} catch (error) {
  check('未抛异常', false, error.message);
} finally {
  if (child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  fs.rmSync(root, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok);
console.log('\n' + (checks.length - failed.length) + ' / ' + checks.length + ' 通过');
process.exit(failed.length === 0 ? 0 : 1);

#!/usr/bin/env node
// 冒烟测试：起一个服务子进程，走一遍握手 → 初始化 → 列节 → 读 → 搜 → 追加 → 去重 → 参数校验 → 协议边界，
// 并确认任何响应里都不出现数据目录的绝对路径。用完删临时目录。
//
// 运行：node smoke.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = new URL('./server.mjs', import.meta.url);
// 有 package.json 就用它；单独拷到工具目录（没有 package.json）时退回服务自带版本号。
// 只有「文件不存在」才回退：JSON 写坏了、权限不对这类问题必须暴露出来，不能静默用另一个版本号。
const EXPECTED_VERSION = await (async () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  } catch (error) {
    if (error && error.code === 'ENOENT') return (await import('./server.mjs')).SERVER_VERSION;
    throw error;
  }
})();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-facts-smoke-'));
const child = spawn(process.execPath, [SERVER.pathname.replace(/^\/([A-Za-z]:)/, '$1')], {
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
const callTool = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
const asJson = (result) => JSON.parse(result.content[0].text);

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
};

const nextRaw = async (from) => {
  for (let i = 0; i < 100; i += 1) {
    if (raw.length > from) return JSON.parse(raw[from]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('等不到响应');
};
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const init = (await request('initialize', { protocolVersion: '2025-11-25' })).result;
  check('握手返回协议版本', typeof init.protocolVersion === 'string', init.protocolVersion);
  check('服务名与版本', init.serverInfo.name === 'machine-facts' && init.serverInfo.version === EXPECTED_VERSION, init.serverInfo.version);
  check('instructions 用换行分隔且提到 kind', init.instructions.includes('\n') && init.instructions.includes('kind'));

  const tools = (await request('tools/list', {})).result.tools;
  check('六个工具都在', tools.length === 6 && tools.some((t) => t.name === 'machine_rules'),
    tools.map((t) => t.name).join(', '));
  // 没有 RULES.md 时 instructions 保留用法并显式警告规则未加载
  check('无 RULES.md 时 instructions 显式警告未加载且保留用法',
    init.instructions.includes('全局规则（RULES.md）未能加载') && init.instructions.includes('machine_search')
    && !init.instructions.includes('全局规则测试'));
  check('工具带注解', tools.every((t) => t.annotations && typeof t.annotations.readOnlyHint === 'boolean'));
  check('工具带 outputSchema', tools.every((t) => t.outputSchema && t.outputSchema.type === 'object'));
  const append = tools.find((t) => t.name === 'machine_append');
  check('append 非幂等', append.annotations.idempotentHint === false);
  check('append 的 kind 必填', append.inputSchema.required.includes('kind'));

  // RULES.md：现读磁盘 → machine_rules 工具；并随 initialize 的 instructions 下发
  const RULES_TEXT = '# 全局规则测试\n- 冒烟测试用的一行规则';
  fs.writeFileSync(path.join(root, 'RULES.md'), RULES_TEXT, 'utf8');
  const rulesRes = asJson(await callTool('machine_rules', {}));
  check('machine_rules 返回 RULES.md 正文', rulesRes.text === RULES_TEXT && rulesRes.bytes === Buffer.byteLength(RULES_TEXT),
    'bytes=' + rulesRes.bytes);
  const init2 = (await request('initialize', { protocolVersion: '2025-11-25' })).result;
  check('initialize 的 instructions 带上 RULES.md', init2.instructions.startsWith(RULES_TEXT)
    && init2.instructions.includes('kind'));
  fs.writeFileSync(path.join(root, 'RULES.md'), RULES_TEXT + '\n- 改完立即生效', 'utf8');
  const rulesRes2 = asJson(await callTool('machine_rules', {}));
  check('改 RULES.md 立即生效（现读磁盘）', rulesRes2.text.includes('改完立即生效'));
  fs.rmSync(path.join(root, 'RULES.md'));
  const initGone = (await request('initialize', { protocolVersion: '2025-11-25' })).result;
  check('RULES.md 缺失时 initialize 显式提示未加载',
    initGone.instructions.includes('未能加载') && initGone.instructions.includes('不要宣称') && initGone.instructions.includes('machine_search'));
  const rulesGone = await callTool('machine_rules', {});
  check('RULES.md 缺失时报结构化错误且不泄露路径',
    rulesGone.isError === true && rulesGone.content[0].text.includes('不存在')
    && rulesGone.structuredContent?.error?.code === 'rules_unavailable'
    && rulesGone.structuredContent?.error?.reason === 'not_found');

  const empty = asJson(await callTool('machine_sections', {}));
  check('空目录时全部标记 missing', empty.missing.length === empty.sections.length);

  const created = asJson(await callTool('machine_init', {}));
  check('machine_init 建出全部小节', created.created.length === empty.sections.length, String(created.created.length));
  const again = asJson(await callTool('machine_init', {}));
  check('machine_init 幂等（第二次全跳过）', again.created.length === 0 && again.skipped.length === empty.sections.length);

  const before = asJson(await callTool('machine_get', { section: 'core' }));
  check('新建小节未复核', before.verifiedStatus === 'missing' && before.unverified === true);
  check('get 返回内容 hash', /^[0-9a-f]{16}$/.test(before.hash));

  const noKind = await callTool('machine_append', { section: 'core', fact: '缺 kind', source: 'smoke.mjs' });
  check('缺 kind 被拒绝', noKind.isError === true && noKind.content[0].text.includes('kind 必填'));

  const vague = await callTool('machine_append', { section: 'core', fact: '模糊来源', source: '互联网', kind: 'measured' });
  check('模糊来源被拒绝', vague.isError === true);

  const appended = asJson(await callTool('machine_append', { section: 'core', fact: '冒烟测试写入的一行', source: 'smoke.mjs', kind: 'measured' }));
  check('追加成功', appended.appended === true && appended.already_exists === false);
  check('追加不刷新复核日期', appended.verified === null && appended.verifiedStatus === 'missing');

  const dup = asJson(await callTool('machine_append', { section: 'core', fact: '冒烟测试写入的一行', source: 'smoke.mjs', kind: 'measured' }));
  check('重复追加被识别', dup.already_exists === true && dup.appended === false);

  const current = asJson(await callTool('machine_get', { section: 'core' }));
  const withHash = asJson(await callTool('machine_append', {
    section: 'core', fact: '带 expected_hash 的追加', source: 'smoke.mjs', kind: 'measured', expected_hash: current.hash,
  }));
  check('expected_hash 一致时追加成功', withHash.appended === true && withHash.hash !== current.hash);
  const conflict = await callTool('machine_append', {
    section: 'core', fact: '过期的 hash', source: 'smoke.mjs', kind: 'measured', expected_hash: current.hash,
  });
  check('expected_hash 过期时报冲突', conflict.isError === true && /content_conflict|已被改动/.test(conflict.content[0].text));

  const longQuery = await callTool('machine_search', { query: 'x'.repeat(501) });
  check('超长 query 被拒绝', longQuery.isError === true && longQuery.content[0].text.includes('500'));

  const after = asJson(await callTool('machine_get', { section: 'core' }));
  check('正文里有追加行', after.text.includes('[measured] 冒烟测试写入的一行'));
  check('modified 是文件修改时间', typeof after.modified === 'string' && after.modified.includes('T'));

  const found = asJson(await callTool('machine_search', { query: '冒烟测试' }));
  check('搜索命中一行', found.hits === 1 && found.returned === 1 && found.truncated === false);

  const newline = await callTool('machine_append', { section: 'core', fact: '第一行\n第二行', source: 'x', kind: 'measured' });
  check('换行被拒绝', newline.isError === true && newline.content[0].text.includes('换行'));

  const noSource = await callTool('machine_append', { section: 'core', fact: '没有来源', kind: 'measured' });
  check('缺 source 被拒绝', noSource.isError === true);

  const badSection = await callTool('machine_get', { section: 'nope' });
  check('未知小节报错', badSection.isError === true && badSection.content[0].text.includes('未知小节'));

  let sawAt = raw.length;
  child.stdin.write('{not json}\n');
  check('坏 JSON 返回 -32700', (await nextRaw(sawAt)).error?.code === -32700);

  sawAt = raw.length;
  child.stdin.write('null\n');
  check('null 消息返回 -32600', (await nextRaw(sawAt)).error?.code === -32600);

  sawAt = raw.length;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await settle();
  check('通知不回包', raw.length === sawAt);

  sawAt = raw.length;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'unknown/notification' }) + '\n');
  await settle();
  check('未知通知不回包', raw.length === sawAt);

  const allJson = raw.every((line) => { try { return JSON.parse(line).jsonrpc === '2.0'; } catch { return false; } });
  check('stdout 只有 JSON-RPC', allJson);

  const leaked = raw.filter((line) => line.includes(root) || /[A-Za-z]:[\\/]/.test(line));
  check('响应里不出现本机路径', leaked.length === 0, leaked.length ? leaked[0].slice(0, 80) : '');
} catch (error) {
  check('未抛异常', false, error.message);
  const leftovers = fs.readdirSync(path.join(root, 'references')).filter((f) => f.startsWith('.'));
  check('没有残留锁/临时文件', leftovers.length === 0, leftovers.join(','));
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

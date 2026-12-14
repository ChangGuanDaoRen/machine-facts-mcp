// 资源边界、符号链接、读取竞态、跨午夜日期、kind 必填、init 脱敏。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer, asJson, textOf } from './helpers.mjs';
import {
  makeContext, resolveConfig, today, scrub, readSectionText, resolveSectionPath,
  MAX_SECTION_BYTES, ToolError,
} from '../server.mjs';

function makeRoot(t, tag = 'guard') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-' + tag + '-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function mkfile(file, text) { fs.writeFileSync(file, text, 'utf8'); }

/** 建 junction；没权限就返回 false，测试标 skip 而不是假装通过。 */
function tryJunction(linkPath, target) {
  try {
    execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, target], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ 跨午夜 */

test('跨午夜：同一次调用内日期固定，不同调用拿到不同日期', () => {
  const config = resolveConfig({});
  const before = makeContext(config, new Date(2026, 11, 31, 23, 59, 30));
  const after = makeContext(config, new Date(2027, 0, 1, 0, 0, 30));
  assert.equal(before.today, '2026-12-31');
  assert.equal(after.today, '2027-01-01');
  // 上下文里的日期是快照：调用内部反复读也只有一个值
  assert.equal(before.today, '2026-12-31');
});

test('跨午夜：长驻服务进程里，两次 append 分别落在两天', async (t) => {
  const root = makeRoot(t, 'midnight');
  const ref = path.join(root, 'references');
  mkfile(path.join(ref, 'core.md'), '# core（复核：2026-01-01）\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());

  const dayOne = today();
  const first = asJson(await srv.call('machine_append', { section: 'core', fact: '午夜前', source: 'test', kind: 'measured' }));
  assert.ok(first.line.startsWith('- ' + dayOne), first.line);

  // 同一服务进程内推进系统时间不可行，改为直接验证「每次调用都重新取日期」：
  // handleMessage 之外的上下文由 startServer 每行创建，这里用一个假 ctx 的对照来锁定语义。
  const cfg = resolveConfig({ MACHINE_ROOT: root });
  const ctxA = makeContext(cfg, new Date(2026, 11, 31, 23, 59, 59));
  const ctxB = makeContext(cfg, new Date(2027, 0, 1, 0, 0, 1));
  assert.notEqual(ctxA.today, ctxB.today);

  // 跨日后同样的内容会作为新的一条写入（append 不幂等）
  const { toolAppend } = await import('../server.mjs');
  const args = { section: 'core', fact: '跨日重复内容', source: 'test', kind: 'measured' };
  const r1 = await toolAppend(args, ctxA);
  const r2 = await toolAppend(args, ctxA);
  assert.equal(r1.appended, true);
  assert.equal(r2.already_exists, true, '同一天同内容应去重');
  const r3 = await toolAppend(args, ctxB);
  assert.equal(r3.appended, true, '换一天应再写一条（append 非幂等）');
  const lines = fs.readFileSync(path.join(ref, 'core.md'), 'utf8').split(/\r?\n/).filter((l) => l.includes('跨日重复内容'));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('- 2026-12-31'));
  assert.ok(lines[1].startsWith('- 2027-01-01'));
});

/* ------------------------------------------------------------ kind / 来源 */

test('kind 必填：缺 kind 明确报错，且不落盘', async (t) => {
  const root = makeRoot(t, 'kind');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const res = await srv.call('machine_append', { section: 'core', fact: '没有 kind', source: 'test' });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /kind 必填/);
  assert.equal(fs.readFileSync(file, 'utf8'), '# core\n');
  const tools = (await srv.request('tools/list', {})).result.tools;
  const append = tools.find((x) => x.name === 'machine_append');
  assert.deepEqual(append.inputSchema.required, ['section', 'fact', 'source', 'kind']);
  assert.deepEqual(append.inputSchema.properties.kind.enum, ['measured', 'user_reported', 'documented']);
});

test('注解：append 非幂等，其余幂等', async (t) => {
  const root = makeRoot(t, 'annot');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const tools = (await srv.request('tools/list', {})).result.tools;
  const byName = Object.fromEntries(tools.map((x) => [x.name, x.annotations]));
  assert.equal(byName.machine_append.idempotentHint, false);
  assert.equal(byName.machine_append.readOnlyHint, false);
  assert.equal(byName.machine_init.idempotentHint, true);
  for (const name of ['machine_sections', 'machine_get', 'machine_search']) {
    assert.equal(byName[name].idempotentHint, true, name);
    assert.equal(byName[name].readOnlyHint, true, name);
  }
});

test('machine_search 的说明里写明可信度边界', async (t) => {
  const root = makeRoot(t, 'desc');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const tools = (await srv.request('tools/list', {})).result.tools;
  const search = tools.find((x) => x.name === 'machine_search').description;
  assert.match(search, /不代表.*仍然成立|仍然有效/);
  assert.match(search, /复核日期/);
  assert.match(search, /machine_sections/);
  assert.match(search, /stale/);
});

/* ------------------------------------------------------------ 资源上限 */

test('超大文件：machine_get / machine_search / machine_append 都明确拒绝，不截断不崩', async (t) => {
  const root = makeRoot(t, 'big');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core — 大文件（复核：2026-01-01）\n' + '填充内容'.repeat(MAX_SECTION_BYTES / 12 + 10));
  assert.ok(fs.statSync(file).size > MAX_SECTION_BYTES);
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());

  const got = await srv.call('machine_get', { section: 'core' });
  assert.equal(got.isError, true);
  assert.match(textOf(got), /超过上限/);

  const found = asJson(await srv.call('machine_search', { query: '填充内容', section: 'core' }));
  assert.equal(found.hits, 0);
  assert.equal(found.truncated, true, '超大文件应标记 truncated');

  const appended = await srv.call('machine_append', { section: 'core', fact: 'x', source: 'test', kind: 'measured' });
  assert.equal(appended.isError, true);
  assert.match(textOf(appended), /超过上限/);

  const status = asJson(await srv.call('machine_sections', {}));
  const core = status.sections.find((s) => s.section === 'core');
  assert.equal(core.unreadable, true);
  assert.equal(core.errorCode, 'too_large');
  assert.deepEqual(status.unreadable, ['core']);
});

test('machine_get 返回内容 hash，人工改文件后 hash 变化', async (t) => {
  const root = makeRoot(t, 'hash');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n正文\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const a = asJson(await srv.call('machine_get', { section: 'core' }));
  assert.match(a.hash, /^[0-9a-f]{16}$/);
  mkfile(file, '# core（复核：2026-01-01）\n正文改过\n');
  const b = asJson(await srv.call('machine_get', { section: 'core' }));
  assert.notEqual(a.hash, b.hash);
});

/* ------------------------------------------------------------ 符号链接 */

test('符号链接小节：junction 指向数据目录外时拒绝读写', async (t) => {
  const root = makeRoot(t, 'link');
  const ref = path.join(root, 'references');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  mkfile(path.join(outside, 'core.md'), '# 外部秘密\n');
  const link = path.join(ref, 'core.md');
  if (!tryJunction(link, outside)) {
    t.skip('当前账户无建 junction 权限，符号链接越界未验证');
    return;
  }
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.throws(() => resolveSectionPath(ref, 'core'), (error) => error instanceof ToolError && error.code === 'symlink_rejected');

  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const got = await srv.call('machine_get', { section: 'core' });
  assert.equal(got.isError, true);
  assert.match(textOf(got), /符号链接|junction/);
  const appended = await srv.call('machine_append', { section: 'core', fact: 'x', source: 'test', kind: 'measured' });
  assert.equal(appended.isError, true);
  assert.equal(fs.readFileSync(path.join(outside, 'core.md'), 'utf8'), '# 外部秘密\n', '外部文件被写了');
  const init = asJson(await srv.call('machine_init', { sections: ['core'] }));
  assert.equal(init.failed[0].code, 'symlink_rejected');
  assert.deepEqual(init.skipped, []);
});

test('符号链接小节：指向数据目录内的另一个文件也一律拒绝（不假装隔离）', async (t) => {
  const root = makeRoot(t, 'linkin');
  const ref = path.join(root, 'references');
  mkfile(path.join(ref, 'tools.md'), '# tools\n');
  const link = path.join(ref, 'core.md');
  if (!tryJunction(link, ref)) {
    t.skip('当前账户无建 junction 权限');
    return;
  }
  assert.throws(() => resolveSectionPath(ref, 'core'), /symlink_rejected|符号链接/);
});

/* ------------------------------------------------------------ 读取竞态 */

test('读取竞态：stat 之后文件被删、被替换、被改名，都只报错或返回新内容，不崩', async (t) => {
  const root = makeRoot(t, 'race');
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n原始\n');

  // 1) 读取前文件消失
  fs.rmSync(file);
  assert.deepEqual(readSectionText(ref, 'core').exists, false);

  // 2) 读取前被替换成目录
  fs.mkdirSync(file);
  assert.throws(() => readSectionText(ref, 'core'), /不是普通文件/);
  fs.rmdirSync(file);

  // 3) 正常读取后又被人工编辑：hash 反映当下内容
  mkfile(file, '# core（复核：2026-01-01）\n第一版\n');
  const a = readSectionText(ref, 'core');
  mkfile(file, '# core（复核：2026-01-01）\n第二版\n');
  const b = readSectionText(ref, 'core');
  assert.notEqual(a.hash, b.hash);
  assert.ok(b.text.includes('第二版'));
});

test('读取竞态：服务运行中文件被删，sections 标 missing，append 报错不重建', async (t) => {
  const root = makeRoot(t, 'race2');
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  await srv.call('machine_get', { section: 'core' });
  fs.rmSync(file);
  const status = asJson(await srv.call('machine_sections', {}));
  assert.deepEqual(status.missing.includes('core'), true);
  const res = await srv.call('machine_append', { section: 'core', fact: 'x', source: 'test', kind: 'measured' });
  assert.equal(res.isError, true);
  assert.equal(fs.existsSync(file), false, 'append 不该悄悄重建文件');
});

test('内容异常：非 UTF-8 字节、BOM、混合换行都能读，不抛异常', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  fs.writeFileSync(path.join(ref, 'core.md'), Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('# core（复核：2026-01-01）\r\n正文\n'),
    Buffer.from([0xff, 0xfe, 0x00]),
  ]));
  const read = readSectionText(ref, 'core');
  assert.equal(read.exists, true);
  assert.ok(read.text.replace(/^\uFEFF/, '').startsWith('# core'));
  fs.rmSync(root, { recursive: true, force: true });
});

function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-guard-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  return root;
}

/* ------------------------------------------------------------ init 脱敏 */

test('machine_init 失败：按类别返回，不含任何绝对路径', async (t) => {
  const root = makeRoot(t, 'initfail');
  const ref = path.join(root, 'references');
  // references 被占成普通文件 → 目录建不出来
  fs.rmSync(ref, { recursive: true, force: true });
  mkfile(ref, '占位');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const res = await srv.call('machine_init', { sections: ['core', 'tools'] });
  const body = asJson(res);
  assert.equal(body.failed.length, 2);
  assert.deepEqual(body.failed.map((f) => f.section).sort(), ['core', 'tools']);
  for (const f of body.failed) {
    assert.match(f.code, /^(path_missing|conflict|permission_denied|io_error|disk_full|read_only|bad_path|lock_timeout)$/);
    assert.equal(typeof f.message, 'string');
  }
  assert.equal(textOf(res).includes(root), false, '返回里出现了数据根目录');
  assert.equal(/[A-Za-z]:[\\/]/.test(textOf(res)), false, '返回里出现了盘符路径');
});

test('scrub：数据目录、盘符路径、Node 安装前缀都被抹掉', () => {
  const config = { root: 'C:\\data\\mf', ref: 'C:\\data\\mf\\references' };
  const out = scrub('失败于 C:\\data\\mf\\references\\core.md 与 D:/other/x.txt 和 ' + process.execPath, config);
  assert.equal(out.includes('C:\\data\\mf'), false);
  assert.equal(out.includes('D:/other'), false);
  assert.equal(out.includes(path.dirname(process.execPath)), false);
  assert.ok(out.includes('（本机路径）') || out.includes('（数据目录）'));
});

test('machine_init：同名条目是目录时按 not_a_file 报错，不覆盖', async (t) => {
  const root = makeRoot(t, 'initdir');
  const ref = path.join(root, 'references');
  fs.mkdirSync(path.join(ref, 'core.md'));
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const res = asJson(await srv.call('machine_init', { sections: ['core'] }));
  assert.deepEqual(res.created, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].code, 'not_a_file');
  assert.equal(fs.lstatSync(path.join(ref, 'core.md')).isDirectory(), true);
});

/* ------------------------------------------------------------ expected_hash */

test('expected_hash：一致时正常追加，返回新 hash', async (t) => {
  const root = makeRoot(t, 'hashok');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n正文\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const got = asJson(await srv.call('machine_get', { section: 'core' }));
  const res = asJson(await srv.call('machine_append', {
    section: 'core', fact: '带 hash 的追加', source: 'test', kind: 'measured', expected_hash: got.hash,
  }));
  assert.equal(res.appended, true);
  assert.match(res.hash, /^[0-9a-f]{16}$/);
  assert.notEqual(res.hash, got.hash);
  assert.ok(fs.readFileSync(file, 'utf8').includes('带 hash 的追加'));
});

test('expected_hash：文件被手工改过就拒绝写入（content_conflict），原内容不动', async (t) => {
  const root = makeRoot(t, 'hashconflict');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n原始\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const got = asJson(await srv.call('machine_get', { section: 'core' }));

  // 模拟用户用编辑器改了文件
  mkfile(file, '# core（复核：2026-01-01）\n原始\n- 2026-01-01 [measured] 手写的（来源：编辑器）\n');
  const afterEdit = fs.readFileSync(file, 'utf8');

  const res = await srv.call('machine_append', {
    section: 'core', fact: '不该写进去', source: 'test', kind: 'measured', expected_hash: got.hash,
  });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /content_conflict|已被改动/);
  assert.equal(fs.readFileSync(file, 'utf8'), afterEdit, '冲突时改了文件');
  assert.equal(textOf(res).includes(fs.readFileSync(file, 'utf8')), false);
});

test('expected_hash：格式不对直接报参数错误；不传则维持原行为', async (t) => {
  const root = makeRoot(t, 'hasharg');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());

  for (const bad of ['xyz', '123', 42, 'g'.repeat(16), 'a'.repeat(65)]) {
    const res = await srv.call('machine_append', {
      section: 'core', fact: 'f', source: 'test', kind: 'measured', expected_hash: bad,
    });
    assert.equal(res.isError, true, '应拒绝：' + String(bad));
    assert.match(textOf(res), /expected_hash/);
  }
  const noHash = asJson(await srv.call('machine_append', { section: 'core', fact: '不带 hash', source: 'test', kind: 'measured' }));
  assert.equal(noHash.appended, true);
});

test('expected_hash 出现在 inputSchema 与工具描述里', async (t) => {
  const root = makeRoot(t, 'hashschema');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const append = (await srv.request('tools/list', {})).result.tools.find((x) => x.name === 'machine_append');
  assert.ok(append.inputSchema.properties.expected_hash, '缺 expected_hash 参数');
  assert.equal(append.inputSchema.properties.expected_hash.maxLength, 64);
  assert.match(append.description, /expected_hash/);
  assert.match(append.description, /不要同时手工编辑/);
});

/* ------------------------------------------------------------ 查询长度 */

test('machine_search：query 超过 500 字符明确报错，schema 同步', async (t) => {
  const root = makeRoot(t, 'querylen');
  mkfile(path.join(root, 'references', 'core.md'), '# core\n正文\n');
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  const long = 'x'.repeat(501);
  const res = await srv.call('machine_search', { query: long });
  assert.equal(res.isError, true);
  assert.match(textOf(res), /500/);
  const ok = asJson(await srv.call('machine_search', { query: 'x'.repeat(500) }));
  assert.equal(ok.hits, 0);
  const tool = (await srv.request('tools/list', {})).result.tools.find((x) => x.name === 'machine_search');
  assert.equal(tool.inputSchema.properties.query.maxLength, 500);
});

/* ------------------------------------------------------------ 有界读取 */

test('有界读取：只申请 maxBytes + 1，超过即 too_large，且 fd 都被关掉', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, 'x'.repeat(900));
  // 上限设成 100 字节：必须报 too_large，而不是先读 900 字节再判断
  assert.throws(() => readSectionText(ref, 'core', { maxBytes: 100 }), (error) => error.code === 'too_large');
  // 上限 1000：能读到全部 900 字节
  const read = readSectionText(ref, 'core', { maxBytes: 1000 });
  assert.equal(read.bytesRead, 900);
  assert.equal(read.text.length, 900);
  assert.equal(read.hash.length, 64);
  // 反复读 + 反复失败，不应累积句柄（读路径 finally 里关 fd）
  for (let i = 0; i < 500; i += 1) {
    readSectionText(ref, 'core', { maxBytes: 1000 });
    try { readSectionText(ref, 'core', { maxBytes: 10 }); } catch { /* 预期 */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('有界读取：打开后文件被替换或权限变化，返回可理解的错误', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core\n');
  const read = readSectionText(ref, 'core');
  assert.equal(read.exists, true);
  // 换成目录：lstat 阶段就拦下
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(() => readSectionText(ref, 'core'), (error) => error.code === 'not_a_file');
  fs.rmdirSync(file);
  // 消失
  assert.equal(readSectionText(ref, 'core').exists, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('O_NOFOLLOW 支持情况被如实标出（Windows 上不靠它）', async () => {
  const { OPEN_NOFOLLOW_SUPPORTED } = await import('../server.mjs');
  assert.equal(typeof OPEN_NOFOLLOW_SUPPORTED, 'boolean');
  assert.equal(OPEN_NOFOLLOW_SUPPORTED, process.platform !== 'win32');
});

/* ------------------------------------------- 读取期间文件增长（V1.3.1 回归） */

test('读取竞态：fstat 之后文件增长且仍在上限内，必须返回完整正文而不是截断', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  const head = '# core（复核：2026-01-01）\n';
  mkfile(file, head + 'A'.repeat(10)); // 首次 fstat 时只有 43 字节

  const originalFstat = fs.fstatSync;
  let grown = false;
  fs.fstatSync = function patched(fd, ...rest) {
    const st = originalFstat.call(fs, fd, ...rest);
    if (!grown) {
      grown = true;
      fs.appendFileSync(file, 'B'.repeat(90)); // fstat 之后长到 133 字节，仍远小于上限
    }
    return st;
  };
  let read;
  try {
    read = readSectionText(ref, 'core', { maxBytes: 1000 });
  } finally {
    fs.fstatSync = originalFstat;
  }
  assert.equal(grown, true, '注入没生效');
  const actual = fs.readFileSync(file);
  assert.equal(fs.statSync(file).size, actual.length);
  assert.equal(read.bytesRead, actual.length, '只读到了旧大小附近的数据（截断）');
  assert.equal(read.text, actual.toString('utf8'), '返回的正文不是完整内容');
  assert.equal(read.hash, crypto.createHash('sha256').update(actual).digest('hex'), 'hash 是对截断内容算的');
  assert.ok(read.text.endsWith('B'.repeat(90)), '尾部增长的内容丢了');
  // 句柄已关闭：Windows 上有打开句柄时改名会失败
  fs.renameSync(file, file + '.moved');
  fs.rmSync(root, { recursive: true, force: true });
});

test('读取竞态：fstat 之后增长到超过上限 → too_large，不返回部分正文', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core\n' + 'A'.repeat(20));

  const originalFstat = fs.fstatSync;
  let grown = false;
  fs.fstatSync = function patched(fd, ...rest) {
    const st = originalFstat.call(fs, fd, ...rest);
    if (!grown) { grown = true; fs.appendFileSync(file, 'B'.repeat(500)); }
    return st;
  };
  try {
    assert.throws(() => readSectionText(ref, 'core', { maxBytes: 100 }), (error) => error.code === 'too_large');
  } finally {
    fs.fstatSync = originalFstat;
  }
  fs.renameSync(file, file + '.moved'); // 句柄已关
  fs.rmSync(root, { recursive: true, force: true });
});

test('读取竞态：读到 EOF 但文件比读到的长 → content_changed，不给正文也不给 hash', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n' + 'C'.repeat(200));

  const originalRead = fs.readSync;
  let calls = 0;
  fs.readSync = function patched(fd, buf, offset, length, position) {
    calls += 1;
    if (calls === 1) return originalRead.call(fs, fd, buf, offset, Math.min(length, 10), position);
    return 0; // 假装 EOF，但文件其实还有内容
  };
  try {
    assert.throws(() => readSectionText(ref, 'core'), (error) => {
      assert.equal(error.code, 'content_changed');
      assert.match(error.message, /读取过程中被改写/);
      assert.equal(/hash|正文/.test(error.message), true);
      return true;
    });
  } finally {
    fs.readSync = originalRead;
  }
  fs.renameSync(file, file + '.moved'); // 出错的路径也要关 fd
  fs.rmSync(root, { recursive: true, force: true });
});

test('读取竞态：连续 200 次失败读取不泄漏句柄', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core\n' + 'D'.repeat(50));
  for (let i = 0; i < 200; i += 1) {
    try { readSectionText(ref, 'core', { maxBytes: 10 }); } catch (error) {
      assert.equal(error.code, 'too_large');
    }
  }
  fs.renameSync(file, file + '.moved');
  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------- 读取复核本身失败（V1.3.2 回归） */

test('读取复核：读完后的第二次 fstat 失败 → io_error，不返回正文、hash 或字节数，且 fd 已关闭', () => {
  const root = mkRoot();
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n' + 'F'.repeat(40));

  // 确定性注入：第 1 次 fstat（读前）走真实实现，第 2 次（读后复核）直接报错。
  const originalFstat = fs.fstatSync;
  let calls = 0;
  fs.fstatSync = function patched(fd, ...rest) {
    calls += 1;
    if (calls === 1) return originalFstat.call(fs, fd, ...rest);
    const error = new Error('模拟 fstat 失败');
    error.code = 'EIO';
    throw error;
  };
  let thrown = null;
  let result = null;
  try {
    result = readSectionText(ref, 'core');
  } catch (error) {
    thrown = error;
  } finally {
    fs.fstatSync = originalFstat;
  }

  assert.equal(calls, 2, '注入没生效：第二次 fstat 没被调用');
  assert.equal(result, null, 'fstat 失败后仍然返回了正常读取结果');
  assert.ok(thrown instanceof ToolError, '抛出的不是 ToolError');
  assert.equal(thrown.code, 'io_error');
  assert.match(thrown.message, /复核文件状态失败/);
  // 失败时不得夹带读取结果
  assert.equal(thrown.text, undefined);
  assert.equal(thrown.hash, undefined);
  assert.equal(thrown.bytesRead, undefined);
  assert.equal(thrown.stat, undefined);
  // 异常路径也关 fd：Windows 上有遗留句柄时改名会失败
  fs.renameSync(file, file + '.moved');
  fs.rmSync(root, { recursive: true, force: true });
});

test('machine_search 与 machine_get 正常读取返回有效结果', async (t) => {
  const root = makeRoot(t, 'racetool');
  const file = path.join(root, 'references', 'core.md');
  mkfile(file, '# core（复核：2026-01-01）\n关键词\n' + 'E'.repeat(30));
  const srv = startServer({ MACHINE_ROOT: root });
  t.after(() => srv.close());
  // 正常路径：搜索能命中，读全文能拿到完整正文与 hash
  const normal = asJson(await srv.call('machine_search', { query: '关键词', section: 'core' }));
  assert.equal(normal.hits, 1);
  const got = asJson(await srv.call('machine_get', { section: 'core' }));
  assert.match(got.hash, /^[0-9a-f]{16}$/);
  assert.equal(got.text, fs.readFileSync(file, 'utf8'), '读全文不是完整正文');
});

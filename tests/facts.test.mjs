// 纯函数单元测试：配置、日期、行格式、去重、参数校验、锁与原子写。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveConfig, ConfigError, DEFAULT_SECTIONS, DEFAULT_STALE_DAYS, KINDS,
  isIsoDate, daysBetween, today, parseVerified, firstLineTitle,
  formatFactLine, parseFactLine, findDuplicate,
  normalizeSection, validateFactArgs,
  withSectionLock, writeAtomic, SERVER_VERSION, readLockOwner, inspectLock, releaseOwnLock,
} from '../server.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mf-facts-'));

test('默认配置：数据放脚本目录，七个小节，30 天过期', () => {
  const cfg = resolveConfig({});
  assert.deepEqual(cfg.sections, DEFAULT_SECTIONS);
  assert.equal(cfg.staleDays, DEFAULT_STALE_DAYS);
  assert.ok(cfg.ref.endsWith('references'));
});

test('MACHINE_ROOT 生效', () => {
  const cfg = resolveConfig({ MACHINE_ROOT: 'C:/tmp/data' });
  assert.equal(cfg.ref, path.join('C:/tmp/data', 'references'));
});

test('MACHINE_SECTIONS：合法值去重并转小写，非法值直接报错不静默过滤', () => {
  // 大小写与空格是规范化，不算静默过滤
  assert.deepEqual(resolveConfig({ MACHINE_SECTIONS: 'Core, tools ,core' }).sections, ['core', 'tools']);
  assert.throws(() => resolveConfig({ MACHINE_SECTIONS: 'a b' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_SECTIONS: 'a b' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_SECTIONS: '1abc' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_SECTIONS: ',' }), ConfigError);
});

test('MACHINE_STALE_DAYS：默认 30，非法值报错，合理范围 1–3650', () => {
  assert.equal(resolveConfig({ MACHINE_STALE_DAYS: '7' }).staleDays, 7);
  assert.throws(() => resolveConfig({ MACHINE_STALE_DAYS: 'abc' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_STALE_DAYS: '0' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_STALE_DAYS: '-3' }), ConfigError);
  assert.throws(() => resolveConfig({ MACHINE_STALE_DAYS: '9999' }), ConfigError);
});

test('isIsoDate：只认真实存在的日历日', () => {
  assert.equal(isIsoDate('2026-12-13'), true);
  assert.equal(isIsoDate('2024-02-29'), true);
  assert.equal(isIsoDate('2026-02-29'), false);
  assert.equal(isIsoDate('2026-13-01'), false);
  assert.equal(isIsoDate('2026-1-1'), false);
  assert.equal(isIsoDate('2026-04-31'), false);
  assert.equal(isIsoDate(''), false);
  assert.equal(isIsoDate(null), false);
});

test('daysBetween：跨月与跨年按 UTC 算，不因时区漂移', () => {
  assert.equal(daysBetween('2026-01-31', '2026-02-01'), 1);
  assert.equal(daysBetween('2025-12-31', '2026-01-01'), 1);
  assert.equal(daysBetween('2026-03-01', '2026-01-01'), -59);
  assert.equal(daysBetween('bad', '2026-01-01'), null);
});

test('today：本地日期，YYYY-MM-DD', () => {
  assert.match(today(new Date(2026, 0, 5, 10, 0, 0)), /^2026-01-0[45]$/);
});

test('parseVerified：只读首行，区分 ok / missing / invalid', () => {
  assert.deepEqual(parseVerified('# core — 机型（复核：2026-01-31）\n复核：2020-01-01'), { value: '2026-01-31', status: 'ok' });
  assert.deepEqual(parseVerified('# core — 机型'), { value: null, status: 'missing' });
  assert.deepEqual(parseVerified('# core（复核：2026-02-30）'), { value: null, status: 'invalid' });
  assert.deepEqual(parseVerified('# core（复核：昨天）'), { value: null, status: 'invalid' });
  assert.deepEqual(parseVerified(''), { value: null, status: 'missing' });
});

test('firstLineTitle：去掉 # 和复核括号', () => {
  assert.equal(firstLineTitle('# core — 机型与目录（复核：2026-01-31）\n下一行'), 'core — 机型与目录');
  assert.equal(firstLineTitle('core — 没有井号'), 'core — 没有井号');
});

test('事实行：格式与解析互逆，老格式也能读', () => {
  const line = formatFactLine({ date: '2026-12-13', kind: 'measured', fact: 'Node 26', source: 'node --version' });
  assert.equal(line, '- 2026-12-13 [measured] Node 26（来源：node --version）');
  assert.deepEqual(parseFactLine(line), { date: '2026-12-13', kind: 'measured', fact: 'Node 26', source: 'node --version', hasSource: true });

  const legacy = '- 2026-12-13 Node 26（来源：node --version）';
  assert.deepEqual(parseFactLine(legacy), { date: '2026-12-13', kind: null, fact: 'Node 26', source: 'node --version', hasSource: true });
  assert.equal(parseFactLine('- 2026-12-13 [measured] 没来源').hasSource, false);
  // 来源里带括号（真实数据里很常见，如「（返回 unauthorized）」）也要能解析出来
  const nested = parseFactLine('- 2026-12-13 事（来源：实测（返回 unauthorized）与 netstat（空））');
  assert.equal(nested.hasSource, true);
  assert.equal(nested.fact, '事');
  assert.equal(nested.source, '实测（返回 unauthorized）与 netstat（空）');
  assert.equal(parseFactLine('- 不是一行事实'), null);
  assert.equal(parseFactLine('- 2026-02-30 假日期（来源：x）'), null);
});

test('findDuplicate：同一天同事实同来源才算重复', () => {
  const text = [
    '# core（复核：2026-01-01）',
    '- 2026-12-13 [measured] Node 26（来源：node --version）',
    '- 2026-12-14 [measured] Node 26（来源：node --version）',
  ].join('\n');
  const hit = findDuplicate(text, { date: '2026-12-13', kind: 'measured', fact: 'Node 26', source: 'node --version' });
  assert.ok(hit);
  assert.equal(findDuplicate(text, { date: '2026-12-13', kind: 'measured', fact: 'Node 26', source: '别处' }), null);
  assert.equal(findDuplicate(text, { date: '2026-12-15', kind: 'measured', fact: 'Node 26', source: 'node --version' }), null);
  // 类别不同不算重复（「相同类别」是去重的必要条件）
  assert.equal(findDuplicate(text, { date: '2026-12-13', kind: 'user_reported', fact: 'Node 26', source: 'node --version' }), null);
});

test('normalizeSection：去空格转小写，未知小节报错', () => {
  assert.equal(normalizeSection(' Core ', DEFAULT_SECTIONS), 'core');
  assert.throws(() => normalizeSection('nope', DEFAULT_SECTIONS), /未知小节/);
  assert.throws(() => normalizeSection(42, DEFAULT_SECTIONS), /字符串/);
  assert.throws(() => normalizeSection('', DEFAULT_SECTIONS), /不能为空/);
});

test('validateFactArgs：类型、空值、换行、长度、来源、类别', () => {
  const ok = validateFactArgs({ section: 'core', fact: ' 有读数 ', source: ' 命令 ', kind: 'measured' }, DEFAULT_SECTIONS);
  assert.deepEqual(ok, { section: 'core', fact: '有读数', source: '命令', kind: 'measured', expectedHash: null });
  // v1.2：kind 必填，不再默认 measured
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: 's' }, DEFAULT_SECTIONS), /kind 必填/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: 's', kind: null }, DEFAULT_SECTIONS), /kind 必填/);
  // 来源必须有信息量，不能是「互联网」「AI 判断」这类
  for (const vague of ['互联网', 'AI判断', '未知', 'unknown', '推测']) {
    assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: vague, kind: 'measured' }, DEFAULT_SECTIONS), /可追溯/);
  }

  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a\nb', source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /换行/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a\tb', source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /换行/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a\u0000b', source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /换行/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'x'.repeat(2001), source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /过长/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a（来源：b', source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /来源/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: 's）t', kind: 'measured' }, DEFAULT_SECTIONS), /）|来源/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a' }, DEFAULT_SECTIONS), /source/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: '   ', kind: 'measured' }, DEFAULT_SECTIONS), /不能为空/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: { a: 1 }, source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /字符串/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: ['a'], source: 's', kind: 'measured' }, DEFAULT_SECTIONS), /字符串/);
  assert.throws(() => validateFactArgs({ section: 'core', fact: 'a', source: 's', kind: 'guess' }, DEFAULT_SECTIONS), /kind/);
  assert.equal(validateFactArgs({ section: 'core', fact: 'a', source: 's', kind: 'documented' }, DEFAULT_SECTIONS).kind, 'documented');
  assert.deepEqual(KINDS, ['measured', 'user_reported', 'documented']);
});

test('writeAtomic：替换内容且不留临时文件', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'core.md');
  fs.writeFileSync(file, 'old', 'utf8');
  writeAtomic(file, 'new content');
  assert.equal(fs.readFileSync(file, 'utf8'), 'new content');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('withSectionLock：并发第二个调用会超时，释放后可再取', async () => {
  const dir = tmpDir();
  let release;
  const held = withSectionLock(dir, 'core', () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await assert.rejects(
    () => withSectionLock(dir, 'core', async () => 'never', { timeoutMs: 120 }),
    /正在被其它进程写入/,
  );
  release('done');
  assert.equal(await held, 'done');
  assert.equal(await withSectionLock(dir, 'core', async () => 'again', { timeoutMs: 1000 }), 'again');
  assert.equal(fs.existsSync(path.join(dir, '.core.lock')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('withSectionLock：残留锁（进程被杀）不会被自动回收，只会超时报错', async () => {
  const dir = tmpDir();
  const lock = path.join(dir, '.core.lock');
  fs.mkdirSync(lock);
  // pid 999999 不存在 = 进程已死；锁目录 mtime 拨到 60 秒前，也照样不能抢
  fs.writeFileSync(path.join(lock, 'owner.json'), '{"pid":999999,"token":"dead"}', 'utf8');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(lock, past, past);
  await assert.rejects(
    () => withSectionLock(dir, 'core', async () => 'never', { timeoutMs: 200 }),
    (error) => error.code === 'lock_timeout' && /手动删除/.test(error.message) && /stale/.test(error.message),
  );
  assert.equal(fs.existsSync(lock), true, '残留锁被删了');
  assert.equal(readLockOwner(lock).token, 'dead', '残留锁内容被改了');
  // 人工确认后删掉，才能继续
  fs.rmSync(lock, { recursive: true, force: true });
  assert.equal(await withSectionLock(dir, 'core', async () => 'ok', { timeoutMs: 500 }), 'ok');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('withSectionLock：持有者还活着时，即使锁很旧也不抢', async () => {
  const dir = tmpDir();
  const lock = path.join(dir, '.core.lock');
  fs.mkdirSync(lock);
  // 用本进程 pid：活着但「很久没动」，必须老老实实超时，不能把别人的锁收走
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'alive' }), 'utf8');
  const past = new Date(Date.now() - 600000);
  fs.utimesSync(lock, past, past);
  await assert.rejects(
    () => withSectionLock(dir, 'core', async () => 'never', { timeoutMs: 200 }),
    /等锁超时|lock_timeout/,
  );
  assert.equal(readLockOwner(lock).token, 'alive', '别人的锁被动了');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inspectLock：absent / active / stale / orphan / broken 分得清', () => {
  const dir = tmpDir();
  const lock = path.join(dir, '.core.lock');
  assert.equal(inspectLock(lock).state, 'absent');

  fs.mkdirSync(lock);
  assert.equal(inspectLock(lock).state, 'orphan', '没有 owner.json 应算 orphan');
  fs.writeFileSync(path.join(lock, 'owner.json'), '{坏 json', 'utf8');
  assert.equal(inspectLock(lock).state, 'orphan');
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), 'utf8');
  assert.equal(inspectLock(lock).state, 'orphan', '缺 token 应算 orphan');
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 't' }), 'utf8');
  assert.equal(inspectLock(lock).state, 'active');
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999, token: 't' }), 'utf8');
  assert.equal(inspectLock(lock).state, 'stale');
  fs.rmSync(lock, { recursive: true, force: true });

  fs.writeFileSync(lock, '不是目录', 'utf8');
  assert.equal(inspectLock(lock).state, 'broken');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('releaseOwnLock：token 对不上就不删（防误删别人的锁）', () => {
  const dir = tmpDir();
  const lock = path.join(dir, '.core.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 4242, token: 'theirs' }), 'utf8');
  assert.equal(releaseOwnLock(lock, 'mine'), false);
  assert.equal(fs.existsSync(lock), true);
  assert.equal(readLockOwner(lock).token, 'theirs');
  assert.equal(releaseOwnLock(lock, 'theirs'), true);
  assert.equal(fs.existsSync(lock), false);
  // owner.json 没了也不删（读不到就说明不确定是谁的）
  fs.mkdirSync(lock);
  assert.equal(releaseOwnLock(lock, 'mine'), false);
  assert.equal(fs.existsSync(lock), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('不同小节互不阻塞', async () => {
  const dir = tmpDir();
  let release;
  const a = withSectionLock(dir, 'core', () => new Promise((resolve) => { release = resolve; }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await withSectionLock(dir, 'tools', async () => 'tools-ok', { timeoutMs: 200 }), 'tools-ok');
  release();
  await a;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('版本号与 package.json 一致', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(SERVER_VERSION, pkg.version);
});

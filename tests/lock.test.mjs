// 锁：多进程压力、持有者被强杀后的恢复、回收竞态、失败路径不留句柄。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer, asJson } from './helpers.mjs';
import { withSectionLock, lockPathOf, readLockOwner, inspectLock } from '../server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'server.mjs');
const SERVER_URL = new URL('../server.mjs', import.meta.url).href;

function makeRoot(t, tag = 'lock') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-' + tag + '-'));
  fs.mkdirSync(path.join(root, 'references'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function appendWithRetry(srv, args, attempts = 12) {
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    const res = await srv.call('machine_append', args);
    if (!res.isError) return asJson(res);
    last = res.content[0].text;
    if (!/等锁超时/.test(last)) throw new Error(last);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('重试 ' + attempts + ' 次仍抢不到锁：' + last);
}

/** 直接以「抢锁」为唯一目的的极简子进程：抢到就写一条，抢不到就报错。 */
function spawnLockWorker(ref, section) {
  const code = `
    import { withSectionLock } from ${JSON.stringify(SERVER_URL)};
    import fs from 'node:fs';
    import path from 'node:path';
    const [ref, section] = process.argv.slice(1);
    try {
      const r = await withSectionLock(ref, section, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return 'held';
      }, { timeoutMs: 30000 });
      process.stdout.write(JSON.stringify({ ok: true, r }));
    } catch (e) { process.stdout.write(JSON.stringify({ ok: false, message: e.message })); }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, ref, section], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => { out += c; });
  return new Promise((resolve) => {
    child.on('exit', () => {
      try { resolve(JSON.parse(out)); } catch { resolve({ ok: false, message: 'no output: ' + out }); }
    });
  });
}

test('8 个独立进程同时争抢同一把锁：无两个同时持锁，全部收尾干净', async (t) => {
  const root = makeRoot(t, 'lock8');
  const ref = path.join(root, 'references');
  const results = await Promise.all(Array.from({ length: 8 }, () => spawnLockWorker(ref, 'core')));
  assert.ok(results.every((r) => r.ok === true), JSON.stringify(results.filter((r) => !r.ok)));
  assert.deepEqual(fs.readdirSync(ref), [], '锁目录或临时文件残留：' + fs.readdirSync(ref).join(','));
});

test('互斥证明：每个子进程持锁期间写入自己的进入/退出标记，区间不得重叠', async (t) => {
  const root = makeRoot(t, 'lockmutex');
  const ref = path.join(root, 'references');
  const code = `
    import { withSectionLock } from ${JSON.stringify(SERVER_URL)};
    import fs from 'node:fs';
    import path from 'node:path';
    const [ref, tag, log] = process.argv.slice(1);
    await withSectionLock(ref, 'core', async () => {
      fs.appendFileSync(log, tag + '-in\\n');
      await new Promise((r) => setTimeout(r, 40));
      fs.appendFileSync(log, tag + '-out\\n');
    }, { timeoutMs: 30000 });
  `;
  const log = path.join(root, 'log.txt');
  const run = (tag) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ref, tag, log], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { err += c; });
    child.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(tag + ' 失败：' + err))));
  });
  await Promise.all(['a', 'b', 'c', 'd'].map(run));
  const events = fs.readFileSync(log, 'utf8').trim().split('\n');
  let depth = 0;
  for (const e of events) {
    depth += e.endsWith('-in') ? 1 : -1;
    assert.ok(depth <= 1, '出现同时持锁：' + events.join(' '));
    assert.ok(depth >= 0, '退出多于进入：' + events.join(' '));
  }
  assert.equal(depth, 0);
  assert.equal(events.length, 8);
});

test('持有者被强杀后：残留锁保留，新进程不抢占，只能人工删锁后恢复', async (t) => {
  const root = makeRoot(t, 'lockkill');
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core — 强杀测试（复核：2026-01-01）\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  // 一个持有锁然后挂死的进程：fn 必须保留一个活动定时器，否则顶层 await 未决时
  // Node 会以 unsettled top-level await 直接退出（Linux 上尤其容易在父进程轮询到之前就退出）。
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withSectionLock } from ${JSON.stringify(SERVER_URL)};
    await withSectionLock(${JSON.stringify(ref)}, 'core', () => new Promise((resolve) => setTimeout(resolve, 60000)), { timeoutMs: 1000 });
  `], { stdio: ['ignore', 'ignore', 'ignore'] });
  const lock = lockPathOf(ref, 'core');
  const started = Date.now();
  while (!fs.existsSync(lock) || !fs.existsSync(path.join(lock, 'owner.json'))) {
    if (Date.now() - started > 5000) throw new Error('等不到子进程拿到锁');
    await new Promise((r) => setTimeout(r, 20));
  }
  const owner = readLockOwner(lock);
  assert.equal(owner.pid, holder.pid);

  await new Promise((resolve) => {
    if (holder.exitCode !== null || holder.signalCode !== null) { resolve(); return; }
    holder.once('exit', resolve);
    holder.kill('SIGKILL'); // Windows 上等价于 TerminateProcess
  });

  // 1) 残留锁还在，且状态是 stale（pid 已不存在）
  const info = inspectLock(lock);
  assert.equal(info.state, 'stale');
  assert.equal(info.owner.token, owner.token);

  // 2) 新进程不会擅自回收：明确超时，文件一个字节都没变
  const srv = startServer({ MACHINE_ROOT: root, MACHINE_LOCK_TIMEOUT_MS: '400' });
  t.after(() => srv.close());
  const blocked = await srv.call('machine_append', { section: 'core', fact: '强杀之后写入', source: 'test', kind: 'measured' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /等锁超时/);
  assert.match(blocked.content[0].text, /手动删除/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, '锁被绕过了');
  assert.equal(fs.existsSync(lock), true, '残留锁被自动删了');

  // 3) 人工确认没有进程在写，删掉锁目录后恢复正常
  fs.rmSync(lock, { recursive: true, force: true });
  const ok = asJson(await srv.call('machine_append', { section: 'core', fact: '人工恢复后写入', source: 'test', kind: 'measured' }));
  assert.equal(ok.appended, true);
  assert.ok(fs.readFileSync(file, 'utf8').includes('人工恢复后写入'));
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(ref).filter((f) => f !== 'core.md'), []);
});

test('多进程同时遇到残留锁：全部超时，谁都不删那把锁', async (t) => {
  const root = makeRoot(t, 'lockrace');
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core — 竞态（复核：2026-01-01）\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  const lock = lockPathOf(ref, 'core');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), '{"pid":999999,"token":"dead","at":"2026-01-01T00:00:00.000Z"}', 'utf8');
  fs.writeFileSync(path.join(lock, 'payload.tmp'), '半截内容', 'utf8');
  const past = new Date(Date.now() - 120000);
  fs.utimesSync(lock, past, past);

  const servers = [0, 1].map(() => startServer({ MACHINE_ROOT: root, MACHINE_LOCK_TIMEOUT_MS: '300' }));
  t.after(() => Promise.all(servers.map((s) => s.close())));
  const results = await Promise.all(servers.flatMap((srv, s) => Array.from({ length: 3 }, (_, i) => srv.call(
    'machine_append', { section: 'core', fact: 'race-' + s + '-' + i, source: 'test', kind: 'measured' },
  ))));
  assert.equal(results.every((r) => r.isError === true), true, '有写入绕过了残留锁');
  assert.equal(results.every((r) => /等锁超时/.test(r.content[0].text)), true);
  assert.equal(fs.existsSync(lock), true, '残留锁被自动删了');
  assert.equal(readLockOwner(lock).token, 'dead');
  assert.equal(fs.readFileSync(file, 'utf8'), before, '文件被写了');
  assert.equal(fs.existsSync(path.join(lock, 'payload.tmp')), true, '残留的临时文件被清理了');
});

test('锁目录被外来进程占成普通文件：报明确错误，不删别人的东西', async (t) => {
  const root = makeRoot(t, 'lockfile');
  const ref = path.join(root, 'references');
  fs.writeFileSync(path.join(ref, 'core.md'), '# core\n', 'utf8');
  const lock = lockPathOf(ref, 'core');
  fs.writeFileSync(lock, '我不是锁目录', 'utf8'); // 损坏的锁
  const srv = startServer({ MACHINE_ROOT: root, MACHINE_LOCK_TIMEOUT_MS: '300' });
  t.after(() => srv.close());
  const res = await srv.call('machine_append', { section: 'core', fact: 'x', source: 'test', kind: 'measured' });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /等锁超时/);
  assert.equal(fs.readFileSync(lock, 'utf8'), '我不是锁目录', '损坏的锁被动了');
});

test('锁创建失败：references 不存在时 append 报错且不留下锁目录或句柄', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-lockfail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const srv = startServer({ MACHINE_ROOT: root, MACHINE_LOCK_TIMEOUT_MS: '300' });
  t.after(() => srv.close());
  const res = await srv.call('machine_append', { section: 'core', fact: 'x', source: 'test', kind: 'measured' });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /锁|小节/);
  assert.equal(fs.existsSync(path.join(root, 'references', '.core.lock')), false);
  // 之后还能正常建节，说明没有卡住
  const init = asJson(await srv.call('machine_init', {}));
  assert.equal(init.created.length, 7);
});

test('withSectionLock：fn 抛错时锁一定释放，句柄不泄漏', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-lockthrow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(() => withSectionLock(dir, 'core', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(lockPathOf(dir, 'core')), false);
  assert.equal(await withSectionLock(dir, 'core', async () => 'ok'), 'ok');
  // 连续 200 次不泄漏：超过默认 fd 软上限会 EMFILE
  for (let i = 0; i < 200; i += 1) await withSectionLock(dir, 'core', async () => i);
  assert.equal(fs.existsSync(lockPathOf(dir, 'core')), false);
});

test('不同小节各自加锁：A 持锁时 B 不受影响', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-lockdiff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let release;
  const held = withSectionLock(dir, 'core', () => new Promise((resolve) => { release = resolve; }));
  await new Promise((r) => setTimeout(r, 30));
  const started = Date.now();
  assert.equal(await withSectionLock(dir, 'tools', async () => 'tools', { timeoutMs: 500 }), 'tools');
  assert.ok(Date.now() - started < 400);
  release();
  await held;
});

test('端到端高并发：6 个服务进程共 30 次追加，全部落盘、无重复、无损坏、无残留', async (t) => {
  const root = makeRoot(t, 'lockstress');
  const ref = path.join(root, 'references');
  const file = path.join(ref, 'core.md');
  fs.writeFileSync(file, '# core — 压测（复核：2026-01-01）\n', 'utf8');

  const servers = Array.from({ length: 6 }, () => startServer({
    MACHINE_ROOT: root,
    MACHINE_LOCK_TIMEOUT_MS: '20000',
  }));
  t.after(() => Promise.all(servers.map((s) => s.close())));

  const jobs = servers.flatMap((srv, s) => Array.from({ length: 5 }, (_, i) => appendWithRetry(
    srv,
    { section: 'core', fact: '压测写入 s' + s + '-' + i, source: 'lock.test', kind: 'measured' },
    20,
  )));
  const results = await Promise.all(jobs);
  assert.equal(results.filter((r) => r.appended).length, 30);

  const text = fs.readFileSync(file, 'utf8');
  const facts = text.split(/\r?\n/).filter((l) => l.startsWith('- '));
  assert.equal(facts.length, 30, '记录数不对：' + facts.length);
  assert.equal(new Set(facts).size, 30, '出现重复记录');
  for (let s = 0; s < 6; s += 1) {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(facts.filter((l) => l.includes('压测写入 s' + s + '-' + i + '（来源：lock.test）')).length, 1, 's' + s + '-' + i);
    }
  }
  assert.ok(text.startsWith('# core — 压测（复核：2026-01-01）\n'), '首行被改坏了');
  assert.ok(text.endsWith('\n'), '文件末尾缺少换行');
  assert.equal(facts.every((l) => /^- \d{4}-\d{2}-\d{2} \[measured\] .+（来源：lock\.test）$/.test(l)), true, '出现格式损坏的行');
  const leftovers = fs.readdirSync(ref).filter((f) => f !== 'core.md');
  assert.deepEqual(leftovers, [], '残留：' + leftovers.join(','));
});

test('owner.json 写不出来：报 lock_failed，不宽泛删除目录里的东西', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-lockowner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = lockPathOf(dir, 'core');

  // 精确注入：只让创建 owner.json 失败，其余文件系统行为保持真实
  const original = fs.openSync;
  const patched = function patched(p, ...rest) {
    if (String(p).endsWith('owner.json')) {
      const error = new Error('EACCES: 注入的权限错误');
      error.code = 'EACCES';
      throw error;
    }
    return original.call(fs, p, ...rest);
  };
  fs.openSync = patched;
  try {
    await assert.rejects(
      () => withSectionLock(dir, 'core', async () => 'never', { timeoutMs: 300 }),
      (error) => error.code === 'lock_failed' && /EACCES/.test(error.message),
    );
  } finally {
    fs.openSync = original;
  }
  // 目录是我们刚建的、里面什么都没有：允许收拾自己留下的空目录
  assert.equal(fs.existsSync(lock), false);
  // 之后能正常加锁，说明没有卡死
  assert.equal(await withSectionLock(dir, 'core', async () => 'ok', { timeoutMs: 500 }), 'ok');

  // 对照：目录里已经有别人的东西时，任何路径都不许删它
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999, token: 'theirs' }), 'utf8');
  await assert.rejects(
    () => withSectionLock(dir, 'core', async () => 'never', { timeoutMs: 200 }),
    /等锁超时/,
  );
  assert.equal(fs.existsSync(lock), true);
  assert.equal(readLockOwner(lock).token, 'theirs');
});

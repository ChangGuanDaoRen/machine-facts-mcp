#!/usr/bin/env node
// machine-facts —— 把一份「机器说明」拆成若干小节（markdown 文件），以 MCP 工具给 agent 查与记。
//
// 设计要点
//   · 只暴露工具：数据放在哪、服务怎么跑，都是服务内部的事，不回给调用方；
//   · Markdown 是唯一存储，人类可以直接改；agent 只经工具读写；
//   · 只追加、不覆盖、不删除：追加不会刷新整节的复核日期；
//   · 多进程安全：按小节加锁（独占创建锁目录）+ 锁内临时文件 + 原子替换；锁不做自动回收；
//   · 协议：MCP / JSON-RPC 2.0 over stdio，stdin 一行一条，stdout 一行一条。
//
// 环境变量
//   MACHINE_ROOT        数据根目录，默认本文件所在目录（其下 references/ 与 RULES.md）
//   MACHINE_SECTIONS    小节列表，逗号分隔；默认 core,tools,network,pitfalls,accounts,mcp,projects
//   MACHINE_STALE_DAYS  复核日期超过多少天算过期，默认 30
//   MACHINE_LOCK_TIMEOUT_MS  等锁的超时，默认 5000
//
// 运行：node server.mjs（零依赖，Node >= 18）

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

export const SERVER_NAME = 'machine-facts';
export const SERVER_VERSION = '1.3.3';
export const DEFAULT_SECTIONS = ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects'];
export const DEFAULT_STALE_DAYS = 30;
export const KINDS = ['measured', 'user_reported', 'documented'];

const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];

const NAME_RE = /^[a-z][a-z0-9_-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const MAX_FACT_CHARS = 2000;
const MAX_SOURCE_CHARS = 500;
const MAX_SEARCH_RESULTS = 40;
const MAX_SEARCH_CONTEXT = 5;
const MAX_SEARCH_OUTPUT_CHARS = 20000;
/** 单条 query 的最大字符数。 */
export const MAX_QUERY_CHARS = 500;
/** 单条 stdio JSON-RPC 消息的最大字节数。 */
export const MAX_MESSAGE_BYTES = 256 * 1024;

/** 单节文件大小上限（字节）：get / append / search / doctor 共用。 */
export const MAX_SECTION_BYTES = 2 * 1024 * 1024;
/** doctor 认为「异常大」的阈值：比上限更早提醒，但不阻止读写。 */
export const MAX_REASONABLE_BYTES = 512 * 1024;
/** 残留临时文件多久没动算孤儿。 */
export const ORPHAN_TMP_MS = 60000;

const TEMP_PREFIX = '.mf-tmp-';

export class ConfigError extends Error {}

function log(...a) {
  try { process.stderr.write('[machine-facts] ' + a.map(String).join(' ') + '\n'); } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ 配置 */

function parseSectionList(raw) {
  const parts = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
  if (parts.length === 0) throw new ConfigError('MACHINE_SECTIONS 为空：至少要给一个小节名');
  const bad = parts.filter((s) => !NAME_RE.test(s));
  if (bad.length > 0) {
    throw new ConfigError('MACHINE_SECTIONS 含非法小节名：' + bad.join('、')
      + '（只允许小写字母开头，后面可跟小写字母、数字、- 或 _）');
  }
  return [...new Set(parts)];
}

function parseStaleDays(raw) {
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_STALE_DAYS;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new ConfigError('MACHINE_STALE_DAYS 必须是正整数，收到：' + text);
  const days = Number(text);
  if (days < 1 || days > 3650) throw new ConfigError('MACHINE_STALE_DAYS 超出合理范围（1–3650），收到：' + text);
  return days;
}

function parseMs(raw, fallback, label) {
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new ConfigError(label + ' 必须是正整数（毫秒），收到：' + text);
  const ms = Number(text);
  if (ms < 50 || ms > 600000) throw new ConfigError(label + ' 超出合理范围（50–600000），收到：' + text);
  return ms;
}

/** 纯函数：从环境变量算出运行配置；非法值抛 ConfigError，不静默降级。 */
export function resolveConfig(env = process.env) {
  const rootRaw = typeof env.MACHINE_ROOT === 'string' ? env.MACHINE_ROOT.trim() : '';
  const root = rootRaw === '' ? HERE : rootRaw;
  const sectionsRaw = typeof env.MACHINE_SECTIONS === 'string' ? env.MACHINE_SECTIONS.trim() : '';
  return {
    root,
    ref: path.join(root, 'references'),
    rulesFile: path.join(root, 'RULES.md'),
    sections: sectionsRaw === '' ? DEFAULT_SECTIONS.slice() : parseSectionList(sectionsRaw),
    staleDays: parseStaleDays(env.MACHINE_STALE_DAYS),
    lockTimeoutMs: parseMs(env.MACHINE_LOCK_TIMEOUT_MS, DEFAULT_LOCK_TIMEOUT_MS, 'MACHINE_LOCK_TIMEOUT_MS'),
  };
}

function formatModifiedTime(ms) {
  const m = new Date(ms);
  const two = (n) => String(n).padStart(2, '0');
  return `${m.getFullYear()}-${two(m.getMonth() + 1)}-${two(m.getDate())} `
    + `${two(m.getHours())}:${two(m.getMinutes())}:${two(m.getSeconds())}`;
}

function rulesFailure(code, error) {
  return { ok: false, code, error };
}

function rulesFailureFromToolError(error) {
  if (error.code === 'io_error') {
    const reason = /（([A-Z0-9_]+)）/.exec(error.message);
    return rulesFailure('unreadable', 'RULES.md 不可读' + (reason ? '（' + reason[1] + '）' : ''));
  }
  return rulesFailure(error.code || 'unreadable', error.message);
}

/**
 * 读全局规则 RULES.md（每次现读：人改完文件，下一次 initialize / machine_rules 就拿到新内容）。
 * 与 machine 小节文件走同一套边界：lstat 拒符号链接/junction、只认普通文件、realpath 边界；
 * 打开后用同一个 fd 做前后 fstat，读取期间文件发生变化就不返回正文。
 * 返回 { ok:true, text, bytes, modified } 或 { ok:false, code, error }；错误文本不带绝对路径。
 */
export function readRules(config) {
  if (!config || !config.rulesFile) return rulesFailure('not_configured', 'RULES.md 未配置');
  try {
    const boundary = config.root || path.dirname(config.rulesFile);
    const resolved = resolvePlainPath(config.rulesFile, boundary, 'RULES.md');
    if (!resolved.exists) return rulesFailure('not_found', 'RULES.md 不存在');
    const read = readResolvedText(resolved, { label: 'RULES.md', maxBytes: null, strictStability: true });
    if (!read.exists) return rulesFailure('not_found', 'RULES.md 不存在');
    const text = read.text.replace(/^\uFEFF/, '').trim();
    if (text === '') return rulesFailure('rules_empty', 'RULES.md 是空的');
    return { ok: true, text, bytes: Buffer.byteLength(text, 'utf8'), modified: formatModifiedTime(read.stat.mtimeMs) };
  } catch (error) {
    if (error instanceof ToolError) return rulesFailureFromToolError(error);
    return rulesFailure('unreadable', 'RULES.md 不可读');
  }
}

/* ------------------------------------------------------------------ 日期 */

/** 严格 YYYY-MM-DD 且必须是真实存在的日历日。 */
export function isIsoDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 本地当天日期，一次操作只算一次，调用方传下去。 */
export function today(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate());
}

/**
 * 每次工具调用一份操作上下文：日期在这里取一次，整个调用内部只认这个值。
 * 服务可以连续运行几周，跨午夜后下一次调用自然拿到新日期。
 */
export function makeContext(config, now = new Date()) {
  return { config, today: today(now) };
}

/** 两个 YYYY-MM-DD 之间相差的天数（b - a），按 UTC 算，避免夏令时与跨时区误差。 */
export function daysBetween(a, b) {
  if (!isIsoDate(a) || !isIsoDate(b)) return null;
  const toMs = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toMs(b) - toMs(a)) / 86400000);
}

/**
 * 只从首行读复核日期。
 * 返回 { value, status }，status 为 ok / missing / invalid。
 */
export function parseVerified(text) {
  const first = String(text ?? '').split(/\r?\n/, 1)[0].replace(/^\uFEFF/, '');
  const m = /复核[：:]\s*([^\s）)]*)/.exec(first);
  if (!m) return { value: null, status: 'missing' };
  const raw = m[1].replace(/[）)]+$/, '');
  if (isIsoDate(raw)) return { value: raw, status: 'ok' };
  return { value: null, status: 'invalid' };
}

/* -------------------------------------------------------------- 文本与行 */

export function firstLineTitle(text) {
  const first = String(text ?? '').split(/\r?\n/, 1)[0].replace(/^\uFEFF/, '');
  return first.replace(/^#\s*/, '').replace(/（复核[：:][^\r\n]*/, '').replace(/复核[：:][^\r\n]*/, '').trim();
}

/** 追加行的格式：`- 2026-12-13 [measured] 事实（来源：命令）` */
export function formatFactLine({ date, kind, fact, source }) {
  return '- ' + date + ' [' + kind + '] ' + fact + '（来源：' + source + '）';
}

/** 解析一行事实；老格式（没有 [kind]）也能读，kind 记为 null。 */
export function parseFactLine(line) {
  const m = /^- (\d{4}-\d{2}-\d{2}) (?:\[([a-z_]+)\] )?(.*)$/.exec(String(line).trim());
  if (!m || !isIsoDate(m[1])) return null;
  const kind = m[2] ?? null;
  let fact = m[3];
  let source = '';
  let hasSource = false;
  // 来源里允许出现「）」这类括号（例如命令输出带括号）：按最后一个「（来源：」切分
  const tail = /^(.*)（来源：([\s\S]*)）$/.exec(fact);
  if (tail) { fact = tail[1]; source = tail[2]; hasSource = true; }
  return { date: m[1], kind, fact: fact.trim(), source: source.trim(), hasSource };
}

/**
 * 看起来像事实行、但格式不规范的行（doctor 用）。
 * 判据：以「- YYYY-MM-DD」开头，或带「（来源：）」标记；表格行（以 | 开头）不算。
 */
export function looksLikeFactLine(line) {
  const s = String(line).trim();
  if (s.startsWith('|')) return false;
  if (/^-\s*\d{4}-\d{2}-\d{2}/.test(s)) return true;
  return s.startsWith('- ') && s.includes('（来源：');
}

/** 同一小节里是否已有同一天、同事实、同来源的记录（类别相同或一方没有类别）。 */
export function findDuplicate(text, candidate) {
  for (const line of String(text).split(/\r?\n/)) {
    const parsed = parseFactLine(line);
    if (!parsed) continue;
    if (parsed.date !== candidate.date) continue;
    if (parsed.fact !== candidate.fact) continue;
    if (parsed.source !== candidate.source) continue;
    if (parsed.kind && candidate.kind && parsed.kind !== candidate.kind) continue;
    return parsed;
  }
  return null;
}

/* ------------------------------------------------------------------ 校验 */

export function normalizeSection(name, sections) {
  if (typeof name !== 'string') throw new Error('section 必须是字符串');
  const s = name.trim().toLowerCase();
  if (s === '') throw new Error('section 不能为空');
  if (!NAME_RE.test(s)) throw new Error('section 名称非法：' + name);
  if (!sections.includes(s)) throw new Error('未知小节：' + s + '（可用：' + sections.join(' / ') + '）');
  return s;
}

function checkText(value, label, maxChars, extraForbidden) {
  if (typeof value !== 'string') throw new Error(label + ' 必须是字符串');
  const s = value.trim();
  if (s === '') throw new Error(label + ' 不能为空');
  if (CONTROL_RE.test(s)) throw new Error(label + ' 不能包含换行、制表或控制字符');
  if (s.length > maxChars) throw new Error(label + ' 过长（上限 ' + maxChars + ' 字符）');
  for (const bad of extraForbidden ?? []) {
    if (s.includes(bad)) throw new Error(label + ' 不能包含「' + bad + '」');
  }
  return s;
}

const VAGUE_SOURCES = new Set([
  '互联网', '网络', '网上', 'unknown', 'n/a', 'na', '-', '?', '未知', '不知道',
  'ai', 'ai判断', 'ai 判断', '模型判断', '推测', '猜测', 'guess', '猜的',
]);

const HASH_RE = /^[0-9a-f]{16,64}$/;

/** expected_hash：调用方之前从 machine_get 拿到的 hash（16 位前缀即可）。 */
export function normalizeExpectedHash(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('expected_hash 必须是字符串');
  const s = value.trim().toLowerCase();
  if (!HASH_RE.test(s)) throw new Error('expected_hash 必须是 16–64 位十六进制（用 machine_get 返回的 hash 即可）');
  return s;
}

export function validateFactArgs(args, sections) {
  const section = normalizeSection(args.section, sections);
  const fact = checkText(args.fact, 'fact', MAX_FACT_CHARS, ['（来源：']);
  const source = checkText(args.source, 'source', MAX_SOURCE_CHARS, ['）']);
  if (VAGUE_SOURCES.has(source.toLowerCase())) {
    throw new Error('source 要写可追溯的来源（命令、读数、用户原话或文档名），不能是「' + source + '」');
  }
  if (args.kind === undefined || args.kind === null) {
    throw new Error('kind 必填：' + KINDS.join(' / ') + '（measured=自己实测；user_reported=用户提供；documented=官方文档）');
  }
  if (typeof args.kind !== 'string' || !KINDS.includes(args.kind)) {
    throw new Error('kind 只能是 ' + KINDS.join(' / ') + '，收到：' + String(args.kind));
  }
  return { section, fact, source, kind: args.kind, expectedHash: normalizeExpectedHash(args.expected_hash) };
}

/* -------------------------------------------------------------- 文件边界 */

/** 错误对象带上可分类的 code，便于统一转成给调用方看的文字。 */
export class ToolError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 普通文件的真实路径，并确认它没有指到边界目录之外。
 * 不存在返回 exists:false；是符号链接（含 junction）一律拒绝——服务只认普通文件。
 * 小节文件与 RULES.md 共用这一套边界检查。
 */
function resolvePlainPath(file, boundaryDir, label) {
  let lstat;
  try {
    lstat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { file, exists: false };
    throw new ToolError('io_error', '无法访问' + label + '（' + error.code + '）');
  }
  if (lstat.isSymbolicLink()) {
    throw new ToolError('symlink_rejected', label + ' 是符号链接或 junction，服务拒绝跟随；请把它换成普通文件');
  }
  if (!lstat.isFile()) {
    throw new ToolError('not_a_file', label + ' 不是普通文件，拒绝读写');
  }
  let realFile;
  let realBase;
  try {
    realFile = fs.realpathSync.native(file);
    realBase = fs.realpathSync.native(boundaryDir);
  } catch (error) {
    throw new ToolError('io_error', '无法解析' + label + ' 的路径（' + error.code + '）');
  }
  if (!isInside(realFile, realBase)) {
    throw new ToolError('outside_root', label + ' 指向数据目录之外，拒绝访问');
  }
  return { file, realFile, realRef: realBase, exists: true, size: lstat.size };
}

export function resolveSectionPath(ref, section) {
  return resolvePlainPath(path.join(ref, section + '.md'), ref, '小节 ' + section);
}

/**
 * 打开小节文件用的 flag。O_NOFOLLOW 在类 Unix 上会让「打开时才发现是符号链接」直接 ELOOP；
 * Windows 不支持这一位（Node 会接受但内核不拦），那边的边界完全靠 lstat + realpath，
 * 所以下面用 OPEN_NOFOLLOW_SUPPORTED 明确标出「哪一层在起作用」。
 */
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
export const OPEN_NOFOLLOW_SUPPORTED = NOFOLLOW_FLAG !== 0 && process.platform !== 'win32';
const OPEN_FLAGS = fs.constants.O_RDONLY | NOFOLLOW_FLAG;

/**
 * 用同一个文件描述符读普通文件：O_NOFOLLOW 打开 → fstat 读前状态 → 有界读取 → fstat 读后复检。
 * maxBytes 为 null 时按读前大小 + 1 分配（用于 RULES.md，不额外规定新上限）；
 * strictStability 为 true 时还要求读前/读后大小与时间戳一致，任何变化都不返回正文。
 * 文件被删/被换/权限变化都转成可读的 ToolError 或 exists:false，不抛原始异常。
 */
function readResolvedText(resolved, options = {}) {
  const label = options.label ?? '文件';
  const maxBytes = options.maxBytes === undefined ? MAX_SECTION_BYTES : options.maxBytes;
  const strictStability = options.strictStability === true;
  if (!resolved.exists) return { exists: false, resolved };

  let fd = null;
  try {
    try {
      fd = fs.openSync(resolved.realFile, OPEN_FLAGS);
    } catch (error) {
      if (error.code === 'ENOENT') return { exists: false, resolved, vanished: true };
      if (error.code === 'ELOOP' || error.code === 'EMLINK') {
        throw new ToolError('symlink_rejected', label + ' 在打开时变成了符号链接，拒绝读取');
      }
      throw new ToolError('io_error', '打开' + label + ' 失败（' + error.code + '）');
    }

    let before;
    try {
      before = fs.fstatSync(fd);
    } catch (error) {
      throw new ToolError('io_error', '读取' + label + ' 的状态失败（' + error.code + '）');
    }
    if (!before.isFile()) throw new ToolError('not_a_file', label + ' 不是普通文件，拒绝读取');
    if (maxBytes !== null && before.size > maxBytes) {
      throw new ToolError('too_large', label + ' 有 ' + before.size + ' 字节，超过上限 ' + maxBytes + '，拒绝读取；请人工拆分该文件');
    }

    // 缓冲区按上限分配（maxBytes + 1），不依赖首次 fstat 的大小：
    // 否则「fstat 之后文件变大、但变大后仍未超过上限」时，只会读到旧大小附近的数据，
    // 然后拿着不完整的正文算 hash 返回——那是静默截断，machine_append 会据此覆盖掉后半截。
    const capacity = maxBytes === null ? before.size + 1 : maxBytes + 1;
    const chunk = Buffer.allocUnsafe(capacity);
    let total = 0;
    while (total < chunk.length) {
      let n;
      try {
        n = fs.readSync(fd, chunk, total, chunk.length - total, total);
      } catch (error) {
        throw new ToolError('io_error', '读取' + label + ' 失败（' + error.code + '）');
      }
      if (n === 0) break; // EOF
      total += n;
    }
    if (maxBytes !== null && total > maxBytes) {
      throw new ToolError('too_large', label + ' 读取时已超过上限 ' + maxBytes + ' 字节，拒绝返回；请人工拆分该文件');
    }

    // 读完再复检：文件在读取期间长大了（或多/少读到字节），就不返回任何正文。
    // 复检本身失败时没有任何可信结论，必须报错：拿 before 顶替 after 会把
    // 「没能验证的读取」当正常结果返回（hash/正文都可能对不上文件）。
    let after;
    try {
      after = fs.fstatSync(fd);
    } catch (error) {
      throw new ToolError('io_error', '读取' + label + ' 后复核文件状态失败（' + error.code + '），本次不返回正文');
    }
    if (maxBytes !== null && after.size > maxBytes) {
      throw new ToolError('too_large', label + ' 在读取过程中超过上限 ' + maxBytes + ' 字节，拒绝返回；请人工拆分该文件');
    }
    const changedDuringRead = after.size !== total
      || (strictStability && (
        before.size !== total
        || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs
      ));
    if (changedDuringRead) {
      const parts = ['读到 ' + total + ' 字节', '文件现在是 ' + after.size + ' 字节'];
      if (strictStability && before.size !== after.size) parts.unshift('读取前是 ' + before.size + ' 字节');
      throw new ToolError('content_changed', label + ' 在读取过程中被改写（' + parts.join('，') + '），本次不返回正文；请重试');
    }

    const data = chunk.subarray(0, total);
    return {
      exists: true,
      resolved,
      stat: after,
      text: data.toString('utf8'),
      hash: crypto.createHash('sha256').update(data).digest('hex'),
      bytesRead: total,
    };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/**
 * 读取小节正文，内存里最多只有 maxBytes + 1 字节。
 * 边界与竞态处理见 readResolvedText：lstat 拒符号链接/非普通文件 → realpath 边界 →
 * O_NOFOLLOW 打开 → fstat 判大小 → 最多读 maxBytes + 1 → fstat 复检。
 */
export function readSectionText(ref, section, options = {}) {
  const resolved = resolveSectionPath(ref, section);
  if (!resolved.exists) return { exists: false, resolved };
  return readResolvedText(resolved, {
    label: '小节 ' + section,
    maxBytes: options.maxBytes ?? MAX_SECTION_BYTES,
    strictStability: false,
  });
}

/* ---------------------------------------------------------------- 锁 */

/**
 * 锁机制（V1.3 起不再自动回收残留锁）
 *
 *   · 锁 = references/.<小节>.lock 目录。`mkdir` 是原子的独占创建：目录存在就说明有人持有；
 *   · 持有者独占创建目录里的 owner.json（flags 'wx'），写 { pid, token, at }，并全程开着句柄；
 *   · 只有持有者能释放：释放前核对 owner.json 里的 token，对不上就不删（防误删别人的锁）；
 *   · 锁目录存在时，无论多旧、owner 进程是否还在，服务都不删除也不移动它；
 *   · 等锁超过 MACHINE_LOCK_TIMEOUT_MS 就报 lock_timeout，绝不越过锁直接写入。
 *
 * 为什么不做自动回收：任何「判断残留 → 删除」都有检查与动作之间的窗口，
 * 一旦判断错就会删掉另一个进程正在用的锁，直接造成写入丢失。
 * 所以残留锁交给 doctor 报告 + 人工确认后手工删除。
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (base, spread) => base + Math.floor(Math.random() * spread);

export function lockPathOf(ref, section) {
  return path.join(ref, '.' + section + '.lock');
}

/** 锁目录的占用者描述；拿不到就返回 null（缺失或损坏）。 */
export function readLockOwner(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
    if (!parsed || typeof parsed.pid !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 进程是否还活着（EPERM = 存在但无权限，按活着算）。 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 只读地描述一把锁的状态，供 doctor 与错误提示使用（不修改任何东西）：
 *   absent  —— 没有锁
 *   active  —— owner.json 可读且 PID 还活着
 *   stale   —— owner.json 可读但 PID 已不存在
 *   orphan  —— 目录在，但 owner.json 缺失/不可读/字段不全/JSON 坏
 *   broken  —— 锁路径不是目录（或无法访问）
 */
export function inspectLock(lockPath) {
  let st;
  try {
    st = fs.lstatSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    return { state: 'broken', reason: error.code };
  }
  const ageSeconds = Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000));
  if (!st.isDirectory()) return { state: 'broken', reason: 'not_a_directory', ageSeconds };
  let raw;
  try {
    raw = fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8');
  } catch (error) {
    return { state: 'orphan', reason: error.code === 'ENOENT' ? 'no_owner_json' : error.code, ageSeconds };
  }
  let owner;
  try {
    owner = JSON.parse(raw);
  } catch {
    return { state: 'orphan', reason: 'owner_json_invalid', ageSeconds };
  }
  if (!owner || !Number.isInteger(owner.pid) || typeof owner.token !== 'string' || owner.token === '') {
    return { state: 'orphan', reason: 'owner_json_incomplete', ageSeconds };
  }
  return { state: isProcessAlive(owner.pid) ? 'active' : 'stale', owner, ageSeconds };
}

/**
 * 释放自己的锁：先核对 token，只有确认这把锁仍是自己创建的才删除。
 * 返回 true = 已删除；false = 锁已不是自己的（或读不到 owner.json），保留不动。
 */
export function releaseOwnLock(lockPath, token) {
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
  } catch (error) {
    log('释放锁前读不到 owner.json（' + (error && error.code) + '），保留锁目录以便人工确认：' + path.basename(lockPath));
    return false;
  }
  if (!owner || owner.token !== token) {
    log('锁已被替换（token 不一致），放弃释放：' + path.basename(lockPath));
    return false;
  }
  try {
    fs.rmSync(lockPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    log('释放锁失败：' + (error && error.code));
    return false;
  }
}

/**
 * 按小节加锁：同一小节串行，不同小节互不影响。
 * 只等不抢：锁目录存在就一直等到超时，然后报 lock_timeout。
 */
export async function withSectionLock(ref, section, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const lockPath = lockPathOf(ref, section);
  const token = crypto.randomBytes(8).toString('hex');

  for (const started = Date.now(); ;) {
    try {
      fs.mkdirSync(lockPath); // 独占创建；已存在必然抛 EEXIST
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw new ToolError('lock_failed', '无法创建小节 ' + section + ' 的锁（' + error.code + '）');
      }
      if (Date.now() - started > timeoutMs) {
        const { state } = inspectLock(lockPath);
        const hint = state === 'stale' || state === 'orphan' || state === 'broken'
          ? '；锁目录看起来是残留（' + state + '），数据不会被自动修复：确认没有进程在写该小节后，手动删除 references/.' + section + '.lock 再重试'
          : '';
        throw new ToolError('lock_timeout', '小节 ' + section + ' 正在被其它进程写入，等锁超时（' + timeoutMs + ' ms）' + hint);
      }
      await sleep(jitter(15, 25));
    }
  }

  let ownerFd = null;
  try {
    ownerFd = fs.openSync(path.join(lockPath, 'owner.json'), 'wx');
    fs.writeSync(ownerFd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
  } catch (error) {
    if (ownerFd !== null) { try { fs.closeSync(ownerFd); } catch { /* ignore */ } ownerFd = null; }
    // 只有「目录是空的」才收拾：那说明里面还没有任何人的 owner.json，不会误删别人的锁。
    // 其它情况（owner.json 已存在、磁盘/权限错误）一律保留并报错，宁可留残留锁。
    let ownEmptyDir = false;
    try { ownEmptyDir = fs.readdirSync(lockPath).length === 0; } catch { ownEmptyDir = false; }
    if (ownEmptyDir) { try { fs.rmdirSync(lockPath); } catch { /* ignore */ } }
    throw new ToolError('lock_failed', '无法写小节 ' + section + ' 的锁信息（' + (error && error.code) + '）'
      + (ownEmptyDir ? '' : '；锁目录已保留，确认没有进程在写后可手动删除'));
  }

  try {
    return await fn();
  } finally {
    if (ownerFd !== null) { try { fs.closeSync(ownerFd); } catch { /* ignore */ } }
    releaseOwnLock(lockPath, token);
  }
}

/* -------------------------------------------------------------- 写入 */

/**
 * 同目录临时文件 + 原子替换。
 * 临时文件放在锁目录里（调用方保证已持锁），所以：
 *   · 进程中途被杀，残留的临时文件跟着锁目录一起，doctor 能看到，下次抢锁时一起隔离；
 *   · rename 成功 = 内容已完整写入，不存在半截文件。
 */
export function writeAtomic(file, text, options = {}) {
  const tmpDir = options.tmpDir;
  const tmp = tmpDir
    ? path.join(tmpDir, 'payload.tmp')
    : path.join(path.dirname(file), TEMP_PREFIX + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 */ }
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new ToolError('write_failed', '写临时文件失败（' + (error && error.code) + '）');
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new ToolError('write_failed', '替换小节文件失败（' + (error && error.code) + '）');
  }
}

/** 内容 hash：sha256 前 16 位十六进制，够当乐观锁用。 */
export function shortHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

function sectionPath(ref, section) {
  return path.join(ref, section + '.md');
}

/* -------------------------------------------------------------- 脱敏 */

/**
 * 把文本里出现的本机路径抹掉。覆盖：
 *   · 数据根目录 / references 目录（含反斜杠、正斜杠两种写法）→「（数据目录）」；
 *   · 服务端 Node 进程自己的安装前缀 →「（本机路径）」；
 *   · 其它任何盘符绝对路径（C:\... / C:/...）→「（本机路径）」。
 * 这是兜底：正常路径不会把路径拼进消息里。
 */
export function scrub(text, config) {
  let s = String(text ?? '');
  const variantsOf = (base) => {
    if (!base) return [];
    return [base, base.replace(/\\/g, '/'), base.replace(/\//g, '\\')];
  };
  const dataDirs = [...new Set([...variantsOf(config?.ref), ...variantsOf(config?.root)])]
    .filter((v) => v.length > 3).sort((a, b) => b.length - a.length);
  const nodeDirs = [...new Set(variantsOf(path.dirname(process.execPath)))]
    .filter((v) => v.length > 3).sort((a, b) => b.length - a.length);
  const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 连目录后面的文件名一起换掉，避免留下「（数据目录）\core.md」这种半截
  const underDir = (dir) => new RegExp(escapeRe(dir) + String.raw`[\\/][^\s"'<>|]*`, 'g');
  for (const v of dataDirs) s = s.replace(underDir(v), '（数据目录）');
  for (const v of nodeDirs) s = s.replace(underDir(v), '（本机路径）');
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]*/g, '（本机路径）');
  return s;
}

/* -------------------------------------------------------------- 工具实现 */

function metaOf(section, text, stat, ctx) {
  const parsed = parseVerified(text);
  const ageDays = parsed.value ? daysBetween(parsed.value, ctx.today) : null;
  return {
    section,
    title: firstLineTitle(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text.split(/\r?\n/).length,
    verified: parsed.value,
    verifiedStatus: parsed.status,
    modified: stat ? stat.mtime.toISOString() : null,
    ageDays,
    stale: ageDays !== null && ageDays > ctx.config.staleDays,
    unverified: parsed.value === null,
    missing: false,
  };
}

export function toolRules(args, ctx) {
  const r = readRules(ctx.config);
  if (!r.ok) throw new ToolError('rules_unavailable', r.error, { reason: r.code });
  return { text: r.text, bytes: r.bytes, modified: r.modified };
}

export function toolSections(args, ctx) {
  const sections = [];
  for (const section of ctx.config.sections) {
    let read;
    try {
      read = readSectionText(ctx.config.ref, section);
    } catch (error) {
      sections.push({ section, missing: false, unreadable: true, errorCode: error.code || 'io_error' });
      continue;
    }
    if (!read.exists) { sections.push({ section, missing: true }); continue; }
    sections.push(metaOf(section, read.text, read.stat, ctx));
  }
  const pick = (test) => sections.filter(test).map((s) => s.section);
  return {
    sections,
    stale: pick((s) => s.stale === true),
    missing: pick((s) => s.missing === true),
    unverified: pick((s) => s.unverified === true),
    unreadable: pick((s) => s.unreadable === true),
    staleDays: ctx.config.staleDays,
  };
}

export function toolGet(args, ctx) {
  const section = normalizeSection(args.section, ctx.config.sections);
  const read = readSectionText(ctx.config.ref, section);
  if (!read.exists) throw new ToolError('missing_section', '小节不可用：' + section + '（文件不存在，可先用 machine_init 创建）');
  return { ...metaOf(section, read.text, read.stat, ctx), hash: read.hash.slice(0, 16), text: read.text };
}

export function toolSearch(args, ctx) {
  if (typeof args.query !== 'string' || args.query.trim() === '') throw new Error('query 不能为空');
  const query = args.query.trim();
  if (query.length > MAX_QUERY_CHARS) {
    throw new Error('query 过长（上限 ' + MAX_QUERY_CHARS + ' 字符，收到 ' + query.length + ' 字符）');
  }
  const contextLines = args.context === undefined ? 1 : Number(args.context);
  if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_SEARCH_CONTEXT) {
    throw new Error('context 必须是 0–' + MAX_SEARCH_CONTEXT + ' 的整数');
  }
  const targets = args.section === undefined || args.section === null
    ? ctx.config.sections
    : [normalizeSection(args.section, ctx.config.sections)];
  const needle = query.toLowerCase();
  const results = [];
  let hits = 0;
  let outputChars = 0;
  let bytesTruncated = false;
  for (const section of targets) {
    let read;
    try {
      read = readSectionText(ctx.config.ref, section);
    } catch (error) {
      if (error.code === 'too_large') { bytesTruncated = true; continue; }
      throw error;
    }
    if (!read.exists) continue;
    const lines = read.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      hits += 1;
      if (results.length >= MAX_SEARCH_RESULTS) continue; // 只计数，不再占内存
      const from = Math.max(0, i - contextLines);
      const to = Math.min(lines.length, i + contextLines + 1);
      const item = {
        section,
        line: i + 1,
        text: lines[i].trim(),
        context: lines.slice(from, to).map((x) => x.trim()).filter(Boolean).join(' ⏎ '),
      };
      outputChars += item.text.length + item.context.length;
      if (outputChars > MAX_SEARCH_OUTPUT_CHARS) { bytesTruncated = true; break; }
      results.push(item);
    }
  }
  return {
    query,
    hits,
    returned: results.length,
    truncated: hits > results.length || bytesTruncated,
    results,
  };
}

export async function toolAppend(args, ctx) {
  const { section, fact, source, kind, expectedHash } = validateFactArgs(args, ctx.config.sections);
  return withSectionLock(ctx.config.ref, section, async () => {
    const read = readSectionText(ctx.config.ref, section);
    if (!read.exists) throw new ToolError('missing_section', '小节不可用：' + section + '（文件不存在，可先用 machine_init 创建）');
    // 调用方给了 expected_hash 就必须匹配：持锁后重新读一次，防止覆盖别人（含手工编辑）刚写的内容
    if (expectedHash && !read.hash.startsWith(expectedHash)) {
      throw new ToolError('content_conflict', '小节 ' + section + ' 的内容在读取后已被改动（hash 不一致），未写入；请重新 machine_get 后再追加');
    }
    const text = read.text;
    const candidate = { date: ctx.today, kind, fact, source };
    if (findDuplicate(text, candidate)) {
      return {
        ok: true,
        section,
        appended: false,
        already_exists: true,
        verified: parseVerified(text).value,
        hash: read.hash.slice(0, 16),
        line: formatFactLine(candidate),
      };
    }
    const line = formatFactLine(candidate);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const next = text.replace(/\s*$/, '') + eol + line + eol;
    if (Buffer.byteLength(next, 'utf8') > MAX_SECTION_BYTES) {
      throw new ToolError('too_large', '小节 ' + section + ' 追加后会超过上限 ' + MAX_SECTION_BYTES + ' 字节，拒绝写入；请人工拆分该文件');
    }
    writeAtomic(read.resolved.file, next, { tmpDir: lockPathOf(ctx.config.ref, section) });
    const nextHash = shortHash(Buffer.from(next, 'utf8'));
    let stat = null;
    try { stat = fs.statSync(read.resolved.file); } catch { stat = null; }
    const meta = metaOf(section, next, stat, ctx);
    return {
      ok: true,
      section,
      appended: true,
      already_exists: false,
      verified: meta.verified,
      verifiedStatus: meta.verifiedStatus,
      modified: meta.modified,
      hash: nextHash,
      line,
    };
  }, { timeoutMs: ctx.config.lockTimeoutMs });
}

/** 把失败原因归成固定几类，绝不回传原始错误文本（里面可能有路径）。 */
export function classifyInitError(error) {
  const code = error && (error.code || (error.cause && error.cause.code));
  if (error instanceof ToolError) return { code: error.code, message: error.message };
  if (code === 'EACCES' || code === 'EPERM') return { code: 'permission_denied', message: '权限不足，无法在该位置创建文件' };
  if (code === 'EEXIST') return { code: 'conflict', message: '目标已存在，未覆盖' };
  if (code === 'ENOSPC' || code === 'EDQUOT') return { code: 'disk_full', message: '磁盘空间不足' };
  if (code === 'EROFS') return { code: 'read_only', message: '目标文件系统只读' };
  if (code === 'ENOENT') return { code: 'path_missing', message: '数据目录不存在且无法创建' };
  if (code === 'ENAMETOOLONG') return { code: 'bad_path', message: '路径过长' };
  return { code: 'io_error', message: '写入失败（' + (code || 'unknown') + '）' };
}

export async function toolInit(args, ctx) {
  const requested = args.sections === undefined || args.sections === null
    ? ctx.config.sections
    : (Array.isArray(args.sections) ? args.sections : [args.sections]);
  const targets = [...new Set(requested.map((name) => normalizeSection(name, ctx.config.sections)))];
  const created = [];
  const skipped = [];
  const failed = [];
  try {
    fs.mkdirSync(ctx.config.ref, { recursive: true });
  } catch (error) {
    const kind = classifyInitError(error);
    return { created, skipped, failed: targets.map((section) => ({ section, ...kind })) };
  }
  for (const section of targets) {
    const file = sectionPath(ctx.config.ref, section);
    try {
      await withSectionLock(ctx.config.ref, section, async () => {
        let existing = null;
        try { existing = fs.lstatSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (existing) {
          if (existing.isSymbolicLink()) throw new ToolError('symlink_rejected', '已存在同名符号链接或 junction，拒绝处理');
          if (!existing.isFile()) throw new ToolError('not_a_file', '已存在同名条目但不是普通文件，拒绝处理');
          skipped.push(section);
          return;
        }
        const body = [
          '# ' + section + ' — 待补',
          '',
          '> 由 machine_init 创建。补完内容后把首行改成 `# ' + section + ' — 说明（复核：YYYY-MM-DD）`，',
          '> 复核日期表示整节都核对过；只追加一条记录不会刷新它。',
          '',
        ].join('\n');
        const fd = fs.openSync(file, 'wx'); // 'wx'：文件已存在就失败，绝不覆盖
        try { fs.writeFileSync(fd, body, 'utf8'); } finally { fs.closeSync(fd); }
        created.push(section);
      }, { timeoutMs: ctx.config.lockTimeoutMs });
    } catch (error) {
      failed.push({ section, ...classifyInitError(error) });
    }
  }
  return { created, skipped, failed };
}

/* ---------------------------------------------------------------- 工具表 */

const readOnlyAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const appendAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const initAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const SECTIONS_SCHEMA = (ctx) => ({ type: 'string', enum: ctx.config.sections, description: '小节名' });

function sectionSummarySchema() {
  return {
    type: 'object',
    properties: {
      section: { type: 'string' },
      title: { type: 'string' },
      bytes: { type: 'integer' },
      lines: { type: 'integer' },
      verified: { type: ['string', 'null'] },
      verifiedStatus: { type: 'string', enum: ['ok', 'missing', 'invalid'] },
      modified: { type: ['string', 'null'] },
      ageDays: { type: ['integer', 'null'] },
      stale: { type: 'boolean' },
      unverified: { type: 'boolean' },
      missing: { type: 'boolean' },
    },
  };
}

export function buildTools(ctx) {
  return [
    {
      name: 'machine_rules',
      description: '全局规则（RULES.md 正文，跨 agent 通用）：每次任务开始先读它并按它办事。'
        + '每次调用现读磁盘，人工改完 RULES.md 立即生效，不用重启服务。'
        + '同一份正文也会随 initialize 的 instructions 下发。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          bytes: { type: 'integer' },
          modified: { type: 'string' },
        },
      },
      annotations: readOnlyAnnotations,
      run: toolRules,
    },
    {
      name: 'machine_sections',
      description: '列出各小节（' + ctx.config.sections.join('/') + '）的状态：标题、字节数、行数、复核日期、最后修改时间、距今天数、是否过期/未复核/缺失/不可读。引用任何小节前先看这里的状态。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          sections: { type: 'array', items: sectionSummarySchema() },
          stale: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          unverified: { type: 'array', items: { type: 'string' } },
          unreadable: { type: 'array', items: { type: 'string' } },
          staleDays: { type: 'integer' },
        },
      },
      annotations: readOnlyAnnotations,
      run: toolSections,
    },
    {
      name: 'machine_get',
      description: '读一整节（含正文，单节上限 ' + MAX_SECTION_BYTES + ' 字节，超出时明确报错而不是截断）。默认小节约定：core=机型/盘/目录约定/运行时/端口；tools=命令与包管理；network=代理/网络链路；pitfalls=踩过的坑；accounts=账号名（不含密钥值）；mcp=已注册的 MCP 服务器；projects=项目清单。',
      inputSchema: {
        type: 'object',
        properties: { section: SECTIONS_SCHEMA(ctx) },
        required: ['section'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { ...sectionSummarySchema().properties, hash: { type: 'string' }, text: { type: 'string' } },
      },
      annotations: readOnlyAnnotations,
      run: toolGet,
    },
    {
      name: 'machine_search',
      description: '全文搜关键词，返回小节、行号、命中行与上下文（最多 ' + MAX_SEARCH_RESULTS + ' 条、约 ' + MAX_SEARCH_OUTPUT_CHARS + ' 字符，超出时 truncated 为 true）。'
        + '注意：命中只说明「这行字出现过」，不代表这条事实现在仍然成立。'
        + '搜索结果不能代替复核日期判断：引用前先看该节在 machine_sections 里的 stale / unverified 状态；'
        + 'stale 或 unverified 的内容不能直接当成当前状态，关键配置（版本、端口、路径）应重新实测。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: MAX_QUERY_CHARS, description: '关键词，大小写不敏感，最多 ' + MAX_QUERY_CHARS + ' 字符' },
          section: { type: 'string', enum: ctx.config.sections, description: '只在某一节里搜（可省略）' },
          context: { type: 'integer', minimum: 0, maximum: MAX_SEARCH_CONTEXT, description: '上下文行数，默认 1' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          hits: { type: 'integer' },
          returned: { type: 'integer' },
          truncated: { type: 'boolean' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                section: { type: 'string' },
                line: { type: 'integer' },
                text: { type: 'string' },
                context: { type: 'string' },
              },
            },
          },
        },
      },
      annotations: readOnlyAnnotations,
      run: toolSearch,
    },
    {
      name: 'machine_append',
      description: '往某一节末尾追加一条事实（只追加，不覆盖、不删除，也不会刷新整节的复核日期）。'
        + 'kind 必填：measured=自己跑命令看到的；user_reported=用户说的；documented=官方文档写的。'
        + 'source 写可追溯来源（命令与读数、用户明确确认、文档名），不要写「互联网」「AI 判断」这类没有信息量的来源。'
        + '同一配置可以有多条不同日期的观测：新观测不会删除旧观测，也不代表旧观测当时是错的。'
        + '同一天、同事实、同来源、同类别的重复追加返回 already_exists=true 且不写入；换一天重试会再写一条（本工具不是幂等的）。'
        + 'expected_hash 可选：填 machine_get 拿到的 hash，服务会在持锁后核对，文件已被别人（含手工编辑）改过就返回 content_conflict 且不写入。'
        + '注意 hash 只能发现「校验时已经发生」的改动，不是编辑器级的互斥锁：本服务正在写同一小节时不要同时手工编辑该文件。',
      inputSchema: {
        type: 'object',
        properties: {
          section: SECTIONS_SCHEMA(ctx),
          fact: { type: 'string', maxLength: MAX_FACT_CHARS, description: '一句事实，写读数或结论，不能含换行' },
          source: { type: 'string', maxLength: MAX_SOURCE_CHARS, description: '可追溯来源：命令与读数、用户原话、文档名（必填）' },
          kind: { type: 'string', enum: KINDS, description: '必填。measured=实测；user_reported=用户提供；documented=官方文档' },
          expected_hash: { type: 'string', minLength: 16, maxLength: 64, pattern: '^[0-9a-fA-F]{16,64}$', description: '可选。机器上该小节读到的 hash（machine_get 返回的 hash 前缀或完整值）；给了就必须一致，否则返回 content_conflict' },
        },
        required: ['section', 'fact', 'source', 'kind'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          section: { type: 'string' },
          appended: { type: 'boolean' },
          already_exists: { type: 'boolean' },
          verified: { type: ['string', 'null'] },
          verifiedStatus: { type: 'string' },
          modified: { type: ['string', 'null'] },
          hash: { type: 'string' },
          line: { type: 'string' },
        },
      },
      annotations: appendAnnotations,
      run: toolAppend,
    },
    {
      name: 'machine_init',
      description: '按小节列表初始化缺失的 markdown 文件（只创建不存在的，绝不覆盖；可安全重复调用）。失败按 permission_denied / conflict / disk_full / read_only / path_missing / bad_path / io_error / lock_timeout 分类返回。',
      inputSchema: {
        type: 'object',
        properties: {
          sections: {
            type: 'array',
            items: { type: 'string', enum: ctx.config.sections },
            description: '要初始化的小节；省略表示全部',
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          created: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'string' } },
          failed: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                section: { type: 'string' },
                code: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
      annotations: initAnnotations,
      run: toolInit,
    },
  ];
}

/* ------------------------------------------------------------ MCP 协议层 */

const INSTRUCTIONS = [
  '这台机器的说明（机型、目录约定、运行时版本、端口、网络链路、踩过的坑、项目清单）。',
  '用法：',
  '1. 机器相关的问题（路径、版本、端口、能不能用）先查这里，不要凭常识猜。',
  '2. 先用 machine_sections 看各小节是否缺失、过期或未复核，再决定查哪一节。',
  '3. 有明确关键词时用 machine_search，命中后再决定要不要读整节。',
  '4. 需要完整上下文（表格、整段约定）时用 machine_get。',
  '5. 写入时必须明确 kind：measured（自己跑命令看到的）、user_reported（用户说的）、documented（官方文档）。',
  '6. source 写可追溯来源：命令与读数、用户明确确认、文档名；不要写「互联网」「AI 判断」「未知」。',
  '7. 搜索结果命中不等于事实仍然有效；stale / unverified 的内容不能直接当现状用，关键配置要重新实测。',
  '8. 同一配置可以有多条不同日期的观测：新观测不删除旧观测，也不自动刷新整节复核日期；最新一条不一定代表当前状态。',
  '9. 追加一条记录不等于整节复核过：verified 只由人复核后修改。',
  '10. 不记录密码、API Key、Token 等凭证；不覆盖、不删除已有事实，只追加。',
].join('\n');

function rulesUnavailableInstructions(rules) {
  return [
    '【警告】全局规则（RULES.md）未能加载：' + rules.error + '（' + rules.code + '）。',
    '在通过 machine_rules 成功读到全局规则正文之前，不要宣称已经收到、已经遵守或已经注入全局规则；本段不是规则正文。',
    '请按需要调用 machine_rules 重试；若仍失败，向用户如实报告全局规则未能加载。',
  ].join('\n');
}

/** initialize 下发的 instructions = 全局规则（RULES.md，有的话放最前）+ 本服务用法；缺规则时显式警告。 */
export function instructionsWithRules(config) {
  const rules = readRules(config);
  if (!rules.ok) return rulesUnavailableInstructions(rules) + '\n\n---\n\n' + INSTRUCTIONS;
  return rules.text + '\n\n---\n\n' + INSTRUCTIONS;
}

function textAndStructured(value) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }],
    structuredContent: typeof value === 'string' ? { text: value } : value,
  };
}

/**
 * 工具返回给调用方的唯一出口：文本与结构化内容都过一遍脱敏。
 * 抛出的异常一律换成不含路径的短句；带 ToolError 的失败额外给出结构化 error 便于机器识别。
 */
function errorResult(message, ctx, errorInfo = null) {
  const clean = scrub(message, ctx.config);
  const result = { content: [{ type: 'text', text: 'ERROR ' + clean }], isError: true };
  if (errorInfo && errorInfo.code) {
    const error = { code: errorInfo.code, message: clean };
    if (errorInfo.reason) error.reason = errorInfo.reason;
    result.structuredContent = { error };
  }
  return result;
}

function sanitizeResult(result, ctx) {
  const safe = {
    ...result,
    content: result.content.map((item) => ({ ...item, text: scrub(item.text, ctx.config) })),
  };
  if (safe.structuredContent) safe.structuredContent = JSON.parse(scrub(JSON.stringify(safe.structuredContent), ctx.config));
  return safe;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
  return typeof id === 'string' || typeof id === 'number' || id === null;
}

/**
 * 处理一条 JSON-RPC 消息。
 * 返回 { result } 或 { error: { code, message } }；合法通知返回 null（不回包）。
 */
export async function handleMessage(msg, ctx) {
  if (!isPlainObject(msg)) return { error: { code: -32600, message: 'Invalid Request：消息必须是 JSON 对象' } };
  if (msg.jsonrpc !== '2.0') return { error: { code: -32600, message: 'Invalid Request：jsonrpc 必须是 "2.0"' } };
  const isNotification = !('id' in msg);
  if (!isNotification && !isValidId(msg.id)) {
    return { error: { code: -32600, message: 'Invalid Request：id 只能是字符串、数字或 null' } };
  }
  if (typeof msg.method !== 'string' || msg.method === '') {
    // 没有 id 的坏消息不是合法通知，仍要回错误（用 id: null）
    return { error: { code: -32600, message: 'Invalid Request：method 必须是非空字符串' } };
  }
  if (msg.params !== undefined && !isPlainObject(msg.params) && !Array.isArray(msg.params)) {
    return { error: { code: -32602, message: 'Invalid params：params 必须是对象或数组' } };
  }
  const params = isPlainObject(msg.params) ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const want = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        result: {
          protocolVersion: SUPPORTED.includes(want) ? want : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: instructionsWithRules(ctx.config),
        },
      };
    }
    case 'ping':
      return { result: {} };
    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/progress':
    case 'notifications/roots/list_changed':
      return isNotification ? null : { result: {} };
    case 'tools/list':
      return {
        result: {
          tools: buildTools(ctx).map(({ name, description, inputSchema, outputSchema, annotations }) => ({
            name, description, inputSchema, outputSchema, annotations,
          })),
        },
      };
    case 'tools/call': {
      if (typeof params.name !== 'string' || params.name === '') {
        return { error: { code: -32602, message: 'Invalid params：tools/call 需要 name' } };
      }
      if (params.arguments !== undefined && params.arguments !== null && !isPlainObject(params.arguments)) {
        return { error: { code: -32602, message: 'Invalid params：arguments 必须是对象' } };
      }
      const tool = buildTools(ctx).find((t) => t.name === params.name);
      if (!tool) return { result: sanitizeResult(errorResult('未知工具：' + params.name, ctx), ctx) };
      try {
        const value = await tool.run(params.arguments ?? {}, ctx);
        return { result: sanitizeResult(textAndStructured(value), ctx) };
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        // 参数校验类错误是调用方的日常反馈，只记一行；其余异常打堆栈，方便排查
        if (!(error instanceof ToolError)) log('工具 ' + tool.name + ' 失败：' + message);
        const errorInfo = error instanceof ToolError
          ? { code: error.code, ...(error.details && error.details.reason ? { reason: error.details.reason } : {}) }
          : null;
        return { result: sanitizeResult(errorResult(message, ctx, errorInfo), ctx) };
      }
    }
    case 'resources/list':
      return { result: { resources: [] } };
    case 'prompts/list':
      return { result: { prompts: [] } };
    default:
      if (isNotification) return null; // 未知通知：按 JSON-RPC 2.0 不回应
      return { error: { code: -32601, message: 'Method not found: ' + msg.method } };
  }
}

/* --------------------------------------------------------------- stdio */

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

export function startServer(env = process.env) {
  let config;
  try {
    config = resolveConfig(env);
  } catch (error) {
    log('配置错误：' + (error && error.message ? error.message : error));
    process.exit(2);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const raw = line.trim();
    if (raw === '') return;
    if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) {
      // 超限消息不进 JSON.parse，也不让服务退出
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '消息过大：单条 JSON-RPC 上限 ' + MAX_MESSAGE_BYTES + ' 字节' } });
      log('收到超长消息（' + Buffer.byteLength(raw, 'utf8') + ' 字节），已拒绝');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const hasId = isPlainObject(msg) && 'id' in msg && isValidId(msg.id);
    const id = hasId ? msg.id : null;
    // 每次调用一份新上下文：跨午夜的长驻进程也能拿到当天日期
    const ctx = makeContext(config);
    Promise.resolve()
      .then(() => handleMessage(msg, ctx))
      .then((out) => {
        if (!out) return; // 合法的通知：不回包
        if (out.error) { send({ jsonrpc: '2.0', id, error: out.error }); return; }
        if (hasId) send({ jsonrpc: '2.0', id, result: out.result });
      })
      .catch((error) => {
        const message = scrub(error && error.message ? error.message : String(error), config);
        if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error：' + message } });
        else log('内部错误：' + message);
      });
  });
  rl.on('close', () => process.exit(0));
  process.on('uncaughtException', (error) => log('uncaught:', error && error.stack));
  process.on('unhandledRejection', (error) => log('unhandled:', error));
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(SELF).toLowerCase();
if (invokedDirectly) startServer();

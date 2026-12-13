#!/usr/bin/env node
// machine-facts —— 把一份「机器说明」拆成若干小节（markdown 文件），以 MCP 工具给 agent 查与记。
//
// 设计要点
//   · 只暴露工具：数据放在哪、服务怎么跑，都是服务内部的事，不回给调用方；
//   · Markdown 是唯一存储，人类可以直接改；agent 只经工具读写；
//   · 只追加、不覆盖、不删除：追加不会刷新整节的复核日期；
//   · 多进程安全：按小节加锁 + 同目录临时文件 + 原子替换；
//   · 协议：MCP / JSON-RPC 2.0 over stdio，stdin 一行一条，stdout 一行一条。
//
// 环境变量
//   MACHINE_ROOT        数据根目录，默认本文件所在目录（其下 references/）
//   MACHINE_SECTIONS    小节列表，逗号分隔；默认 core,tools,network,pitfalls,accounts,mcp,projects
//   MACHINE_STALE_DAYS  复核日期超过多少天算过期，默认 30
//
// 运行：node server.mjs（零依赖，Node >= 18）

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

export const SERVER_NAME = 'machine-facts';
export const SERVER_VERSION = '1.1.0';
export const DEFAULT_SECTIONS = ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects'];
export const DEFAULT_STALE_DAYS = 30;
export const KINDS = ['measured', 'user_reported', 'documented'];

const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];

const NAME_RE = /^[a-z][a-z0-9_-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const MAX_FACT_CHARS = 2000;
const MAX_SOURCE_CHARS = 500;
const MAX_SEARCH_RESULTS = 40;
const MAX_SEARCH_CONTEXT = 5;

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

/** 纯函数：从环境变量算出运行配置；非法值抛 ConfigError，不静默降级。 */
export function resolveConfig(env = process.env) {
  const rootRaw = typeof env.MACHINE_ROOT === 'string' ? env.MACHINE_ROOT.trim() : '';
  const root = rootRaw === '' ? HERE : rootRaw;
  const sectionsRaw = typeof env.MACHINE_SECTIONS === 'string' ? env.MACHINE_SECTIONS.trim() : '';
  return {
    root,
    ref: path.join(root, 'references'),
    sections: sectionsRaw === '' ? DEFAULT_SECTIONS.slice() : parseSectionList(sectionsRaw),
    staleDays: parseStaleDays(env.MACHINE_STALE_DAYS),
  };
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
  const tail = /^(.*)（来源：([^）]*)）$/.exec(fact);
  if (tail) { fact = tail[1]; source = tail[2]; }
  return { date: m[1], kind, fact: fact.trim(), source: source.trim() };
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

export function validateFactArgs(args, sections) {
  const section = normalizeSection(args.section, sections);
  const fact = checkText(args.fact, 'fact', MAX_FACT_CHARS, ['（来源：']);
  const source = checkText(args.source, 'source', MAX_SOURCE_CHARS, ['）']);
  const kindRaw = args.kind === undefined || args.kind === null ? 'measured' : args.kind;
  if (typeof kindRaw !== 'string' || !KINDS.includes(kindRaw)) {
    throw new Error('kind 只能是 ' + KINDS.join(' / ') + '，收到：' + String(kindRaw));
  }
  return { section, fact, source, kind: kindRaw };
}

/* -------------------------------------------------------------- 文件操作 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lockPathOf(ref, section) {
  return path.join(ref, '.' + section + '.lock');
}

/**
 * 按小节加锁：同一小节串行，不同小节互不影响。
 * 锁文件用 O_EXCL 创建；超时或残留（进程被杀）都有处理。
 */
export async function withSectionLock(ref, section, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const lockPath = lockPathOf(ref, section);
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        stale = Date.now() - st.mtimeMs > staleMs;
      } catch {
        continue; // 刚被释放，立刻重试
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* 别的进程先清了 */ }
        log('清理残留锁：' + section);
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error('小节 ' + section + ' 正在被其它进程写入，请稍后重试');
      }
      await sleep(20 + Math.floor(Math.random() * 30));
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

/** 同目录临时文件 + 原子替换；失败时清掉临时文件，目标文件保持原样。 */
export function writeAtomic(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 */ }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function sectionPath(ref, section) {
  return path.join(ref, section + '.md');
}

function readSectionFile(ref, section) {
  const file = sectionPath(ref, section);
  if (!fs.existsSync(file)) throw new Error('小节不可用：' + section + '（文件不存在，可先用 machine_init 创建）');
  const stat = fs.statSync(file);
  const text = fs.readFileSync(file, 'utf8');
  return { file, stat, text };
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
    modified: stat.mtime.toISOString(),
    ageDays,
    stale: ageDays !== null && ageDays > ctx.config.staleDays,
    unverified: parsed.value === null,
    missing: false,
  };
}

export function toolSections(args, ctx) {
  const sections = [];
  for (const section of ctx.config.sections) {
    const file = sectionPath(ctx.config.ref, section);
    if (!fs.existsSync(file)) { sections.push({ section, missing: true }); continue; }
    const stat = fs.statSync(file);
    sections.push(metaOf(section, fs.readFileSync(file, 'utf8'), stat, ctx));
  }
  const pick = (test) => sections.filter(test).map((s) => s.section);
  return {
    sections,
    stale: pick((s) => s.stale === true),
    missing: pick((s) => s.missing === true),
    unverified: pick((s) => s.unverified === true),
    staleDays: ctx.config.staleDays,
  };
}

export function toolGet(args, ctx) {
  const section = normalizeSection(args.section, ctx.config.sections);
  const { stat, text } = readSectionFile(ctx.config.ref, section);
  return { ...metaOf(section, text, stat, ctx), text };
}

export function toolSearch(args, ctx) {
  if (typeof args.query !== 'string' || args.query.trim() === '') throw new Error('query 不能为空');
  const query = args.query.trim();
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
  for (const section of targets) {
    const file = sectionPath(ctx.config.ref, section);
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      hits += 1;
      if (results.length >= MAX_SEARCH_RESULTS) continue; // 只计数，不再占内存
      const from = Math.max(0, i - contextLines);
      const to = Math.min(lines.length, i + contextLines + 1);
      results.push({
        section,
        line: i + 1,
        text: lines[i].trim(),
        context: lines.slice(from, to).map((x) => x.trim()).filter(Boolean).join(' ⏎ '),
      });
    }
  }
  return { query, hits, returned: results.length, truncated: hits > results.length, results };
}

export async function toolAppend(args, ctx) {
  const { section, fact, source, kind } = validateFactArgs(args, ctx.config.sections);
  const file = sectionPath(ctx.config.ref, section);
  return withSectionLock(ctx.config.ref, section, async () => {
    if (!fs.existsSync(file)) throw new Error('小节不可用：' + section + '（文件不存在，可先用 machine_init 创建）');
    const text = fs.readFileSync(file, 'utf8');
    const candidate = { date: ctx.today, kind, fact, source };
    if (findDuplicate(text, candidate)) {
      return {
        ok: true,
        section,
        appended: false,
        already_exists: true,
        verified: parseVerified(text).value,
        line: formatFactLine(candidate),
      };
    }
    const line = formatFactLine(candidate);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const next = text.replace(/\s*$/, '') + eol + line + eol;
    writeAtomic(file, next);
    const stat = fs.statSync(file);
    const meta = metaOf(section, next, stat, ctx);
    return {
      ok: true,
      section,
      appended: true,
      already_exists: false,
      verified: meta.verified,
      verifiedStatus: meta.verifiedStatus,
      modified: meta.modified,
      line,
    };
  });
}

export async function toolInit(args, ctx) {
  const requested = args.sections === undefined || args.sections === null
    ? ctx.config.sections
    : (Array.isArray(args.sections) ? args.sections : [args.sections]);
  const targets = [...new Set(requested.map((name) => normalizeSection(name, ctx.config.sections)))];
  const created = [];
  const skipped = [];
  const failed = [];
  // 锁文件也放在 references/ 里，目录不存在时先建出来
  fs.mkdirSync(ctx.config.ref, { recursive: true });
  for (const section of targets) {
    const file = sectionPath(ctx.config.ref, section);
    try {
      await withSectionLock(ctx.config.ref, section, async () => {
        if (fs.existsSync(file)) { skipped.push(section); return; }
        fs.mkdirSync(ctx.config.ref, { recursive: true });
        // 'wx' 语义：文件已存在就失败，绝不覆盖
        const body = [
          '# ' + section + ' — 待补',
          '',
          '> 由 machine_init 创建。补完内容后把首行改成 `# ' + section + ' — 说明（复核：YYYY-MM-DD）`，',
          '> 复核日期表示整节都核对过；只追加一条记录不会刷新它。',
          '',
        ].join('\n');
        const fd = fs.openSync(file, 'wx');
        try { fs.writeFileSync(fd, body, 'utf8'); } finally { fs.closeSync(fd); }
        created.push(section);
      });
    } catch (error) {
      failed.push({ section, error: String(error && error.message ? error.message : error) });
    }
  }
  return { created, skipped, failed };
}

/* ---------------------------------------------------------------- 工具表 */

const readOnlyAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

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
      modified: { type: 'string' },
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
      name: 'machine_sections',
      description: '列出各小节（' + ctx.config.sections.join('/') + '）的状态：标题、字节数、行数、复核日期、最后修改时间、距今天数、是否过期/未复核/缺失。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: {
        type: 'object',
        properties: {
          sections: { type: 'array', items: sectionSummarySchema() },
          stale: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          unverified: { type: 'array', items: { type: 'string' } },
          staleDays: { type: 'integer' },
        },
      },
      annotations: readOnlyAnnotations,
      run: toolSections,
    },
    {
      name: 'machine_get',
      description: '读一整节（含正文）。默认小节约定：core=机型/盘/目录约定/运行时/端口；tools=命令与包管理；network=代理/网络链路；pitfalls=踩过的坑；accounts=账号名（不含密钥值）；mcp=已注册的 MCP 服务器；projects=项目清单。',
      inputSchema: {
        type: 'object',
        properties: { section: SECTIONS_SCHEMA(ctx) },
        required: ['section'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { ...sectionSummarySchema().properties, text: { type: 'string' } },
      },
      annotations: readOnlyAnnotations,
      run: toolGet,
    },
    {
      name: 'machine_search',
      description: '全文搜关键词，返回小节、行号、命中行与上下文（最多 ' + MAX_SEARCH_RESULTS + ' 条，超出时 truncated 为 true）。问「某个路径/端口/版本/命令在这台机器上是什么」时先用它，不要凭记忆回答；section 可限定单节，context 默认 1 行。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，大小写不敏感' },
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
      description: '往某一节末尾追加一条事实（只追加，不覆盖、不删除，也不会刷新整节的复核日期）。同一天、同事实、同来源、同类别的重复追加会返回 already_exists=true 且不写入。',
      inputSchema: {
        type: 'object',
        properties: {
          section: SECTIONS_SCHEMA(ctx),
          fact: { type: 'string', maxLength: MAX_FACT_CHARS, description: '一句事实，写读数或结论，不能含换行' },
          source: { type: 'string', maxLength: MAX_SOURCE_CHARS, description: '来源：命令、读数或用户原话（必填）' },
          kind: { type: 'string', enum: KINDS, description: 'measured=实测；user_reported=用户提供；documented=官方文档（默认 measured）' },
        },
        required: ['section', 'fact', 'source'],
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
          modified: { type: 'string' },
          line: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: toolAppend,
    },
    {
      name: 'machine_init',
      description: '按小节列表初始化缺失的 markdown 文件（只创建不存在的，绝不覆盖；可安全重复调用）。',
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
              properties: { section: { type: 'string' }, error: { type: 'string' } },
            },
          },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      run: toolInit,
    },
  ];
}

/* ------------------------------------------------------------ MCP 协议层 */

function scrub(text, ctx) {
  return String(text ?? '')
    .split(ctx.config.ref).join('（数据目录）')
    .split(ctx.config.root).join('（数据目录）');
}

const INSTRUCTIONS = [
  '这台机器的说明（机型、目录约定、运行时版本、端口、网络链路、踩过的坑、项目清单）。',
  '用法：',
  '1. 机器相关的问题（路径、版本、端口、能不能用）先查这里，不要凭常识猜。',
  '2. 有明确关键词时先用 machine_search，命中后再决定要不要读整节。',
  '3. 需要完整上下文（表格、整段约定）时用 machine_get。',
  '4. 不确定数据是否完整时先 machine_sections，看 missing / stale / unverified。',
  '5. 写入时必须区分来源：measured（自己跑命令看到的）、user_reported（用户说的）、documented（官方文档）。',
  '6. 过期（stale）信息不能直接当现状用，要复核后再引用。',
  '7. 只记录有明确来源的真实事实，推测不要写成事实。',
  '8. 追加一条记录不等于整节复核过：verified 只由人复核后修改。',
  '9. 不记录密码、API Key、Token 等凭证。',
  '10. 不覆盖、不删除已有事实；只追加。',
].join('\n');

function textAndStructured(value) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }],
    structuredContent: typeof value === 'string' ? { text: value } : value,
  };
}

function errorResult(message, ctx) {
  return { content: [{ type: 'text', text: 'ERROR ' + scrub(message, ctx) }], isError: true };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 处理一条 JSON-RPC 消息。
 * 返回 { result } 或 { error: { code, message } }；通知（无 id）返回 null。
 */
export async function handleMessage(msg, ctx) {
  if (!isPlainObject(msg)) return { error: { code: -32600, message: 'Invalid Request：消息必须是 JSON 对象' } };
  if (msg.jsonrpc !== '2.0') return { error: { code: -32600, message: 'Invalid Request：jsonrpc 必须是 "2.0"' } };
  if (typeof msg.method !== 'string' || msg.method === '') {
    return { error: { code: -32600, message: 'Invalid Request：method 必须是非空字符串' } };
  }
  if ('id' in msg && !(typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null)) {
    return { error: { code: -32600, message: 'Invalid Request：id 只能是字符串、数字或 null' } };
  }
  if (msg.params !== undefined && !isPlainObject(msg.params) && !Array.isArray(msg.params)) {
    return { error: { code: -32602, message: 'Invalid params：params 必须是对象或数组' } };
  }
  const isNotification = !('id' in msg);
  const params = isPlainObject(msg.params) ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const want = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        result: {
          protocolVersion: SUPPORTED.includes(want) ? want : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { result: {} };
    case 'notifications/initialized':
    case 'notifications/cancelled':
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
      if (!tool) return { result: errorResult('未知工具：' + params.name, ctx) };
      try {
        const value = await tool.run(params.arguments ?? {}, ctx);
        return { result: textAndStructured(value) };
      } catch (error) {
        return { result: errorResult(error && error.message ? error.message : error, ctx) };
      }
    }
    case 'resources/list':
      return { result: { resources: [] } };
    case 'prompts/list':
      return { result: { prompts: [] } };
    default:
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
  const ctx = { config, today: today() };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const raw = line.trim();
    if (raw === '') return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const hasId = isPlainObject(msg) && 'id' in msg;
    const id = hasId ? msg.id : null;
    Promise.resolve()
      .then(() => handleMessage(msg, ctx))
      .then((out) => {
        if (!out) return; // 合法的通知：不回包
        // 非法请求（不是合法通知）必须回错误；id 认不出时按 JSON-RPC 用 null
        if (out.error) { send({ jsonrpc: '2.0', id, error: out.error }); return; }
        if (hasId) send({ jsonrpc: '2.0', id, result: out.result });
      })
      .catch((error) => {
        const message = error && error.message ? error.message : String(error);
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

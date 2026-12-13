#!/usr/bin/env node
// machine-facts —— 把一份「机器说明」拆成若干小节（markdown 文件），以 MCP 工具给 agent 查与记。
//
// 设计要点
//   · 只暴露工具：数据放在哪、服务怎么跑，都是服务内部的事，不回给调用方；
//   · 结果与报错里的本机路径统一抹掉（scrub），不外泄目录结构；
//   · 记录型工具只追加到小节末尾，并刷新首行复核日期；
//   · 协议：MCP / JSON-RPC 2.0 over stdio，stdin 一行一条消息，stdout 一行一条响应。
//
// 环境变量
//   MACHINE_ROOT      数据根目录，默认本文件所在目录（其下 references/）
//   MACHINE_SECTIONS  小节列表，逗号分隔
//                     默认 core,tools,network,pitfalls,accounts,mcp,projects
//
// 运行：node server.mjs（零依赖，Node >= 18）

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.MACHINE_ROOT && process.env.MACHINE_ROOT.trim() !== ''
  ? process.env.MACHINE_ROOT.trim()
  : HERE;
const REF = path.join(ROOT, 'references');

const DEFAULT_SECTIONS = ['core', 'tools', 'network', 'pitfalls', 'accounts', 'mcp', 'projects'];
const SECTIONS = parseSections(process.env.MACHINE_SECTIONS) ?? DEFAULT_SECTIONS;

const SERVER_NAME = 'machine-facts';
const SERVER_VERSION = '1.0.0';
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const NAME_RE = /^[a-z][a-z0-9_-]*$/;

function parseSections(raw) {
  if (!raw || raw.trim() === '') return null;
  const list = raw.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => NAME_RE.test(s));
  return list.length > 0 ? [...new Set(list)] : null;
}

function log(...a) {
  try { process.stderr.write('[machine-facts] ' + a.map(String).join(' ') + '\n'); } catch { /* ignore */ }
}

// 回给调用方的任何文本都先抹掉本机路径：服务怎么存数据是它内部的事
function scrub(text) {
  return String(text ?? '')
    .split(REF).join('（数据目录）')
    .split(ROOT).join('（数据目录）');
}

function sectionFile(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!NAME_RE.test(s) || !SECTIONS.includes(s)) {
    throw new Error('未知小节：' + name + '（可用：' + SECTIONS.join(' / ') + '）');
  }
  const p = path.join(REF, s + '.md');
  if (!fs.existsSync(p)) throw new Error('小节不可用：' + s);
  return { name: s, path: p };
}

function readSection(name) {
  const { name: s, path: p } = sectionFile(name);
  return { name: s, path: p, text: fs.readFileSync(p, 'utf8') };
}

/** 取首行标题与复核日期：首行形如 `# core — 机型与目录（复核：2026-01-31）` */
function meta(name, text) {
  const first = (text.split(/\r?\n/, 1)[0] || '').replace(/^\uFEFF/, '').replace(/^#\s*/, '');
  const m = /复核：(\d{4}-\d{2}-\d{2})/.exec(first);
  return {
    section: name,
    title: first.replace(/（复核：[^\r\n]*/, '').trim(),
    verified: m ? m[1] : null,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text.split('\n').length,
  };
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function toolSections() {
  const out = [];
  for (const s of SECTIONS) {
    const p = path.join(REF, s + '.md');
    // 缺文件不算错：列清单时如实标出来，调用方自己决定要不要建
    if (!fs.existsSync(p)) { out.push({ section: s, missing: true }); continue; }
    out.push(meta(s, fs.readFileSync(p, 'utf8')));
  }
  const stale = out.filter((x) => x.verified && (Date.now() - Date.parse(x.verified)) / 86400000 > 30);
  return JSON.stringify({ sections: out, stale: stale.map((x) => x.section) }, null, 1);
}

function toolGet(args) {
  const { name, text } = readSection(args.section);
  return JSON.stringify({ section: name, ...meta(name, text), text }, null, 1);
}

function toolSearch(args) {
  const q = String(args.query || '').trim();
  if (q === '') throw new Error('query 不能为空');
  const ctx = Math.max(0, Math.min(5, Number(args.context ?? 1) || 0));
  if (args.section !== undefined && !SECTIONS.includes(String(args.section))) {
    throw new Error('未知小节：' + args.section + '（可用：' + SECTIONS.join(' / ') + '）');
  }
  const targets = args.section ? [String(args.section)] : SECTIONS;
  const needle = q.toLowerCase();
  const hits = [];
  for (const s of targets) {
    const p = path.join(REF, s + '.md');
    if (!fs.existsSync(p)) continue;
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    lines.forEach((ln, i) => {
      if (ln.toLowerCase().includes(needle)) {
        const from = Math.max(0, i - ctx);
        const to = Math.min(lines.length, i + ctx + 1);
        hits.push({
          section: s, line: i + 1, text: ln.trim(),
          context: lines.slice(from, to).map((x) => x.trim()).filter(Boolean).join(' ⏎ '),
        });
      }
    });
  }
  return JSON.stringify({ query: q, hits: hits.length, results: hits.slice(0, 40) }, null, 1);
}

function toolAppend(args) {
  const { name, path: p, text } = readSection(args.section);
  const fact = String(args.fact || '').trim();
  if (fact === '') throw new Error('fact 不能为空');
  const src = String(args.source || '').trim();
  const line = '- ' + today() + ' ' + fact + (src ? '（来源：' + src + '）' : '');
  const date = today();
  // 首行的「复核：日期」跟着更新；没有这个标记就只在末尾追加
  const body = /复核：\d{4}-\d{2}-\d{2}/.test(text)
    ? text.replace(/复核：\d{4}-\d{2}-\d{2}/, '复核：' + date)
    : text;
  const next = body.replace(/\s*$/, '') + '\n' + line + '\n';
  const final = text.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next;
  fs.writeFileSync(p, final, 'utf8');
  return JSON.stringify({ ok: true, section: name, verified: date, appended: line }, null, 1);
}

const TOOLS = [
  {
    name: 'machine_sections',
    description: '列出各小节（' + SECTIONS.join('/') + '）与首行复核日期；缺文件的标 missing，超过 30 天未复核的进 stale。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => toolSections(),
  },
  {
    name: 'machine_get',
    description: '读一整节。默认小节约定：core=机型/盘/目录约定/运行时/端口；tools=命令与包管理；network=代理/网络链路；pitfalls=踩过的坑；accounts=账号名（不含密钥值）；mcp=已注册的 MCP 服务器；projects=项目清单。',
    inputSchema: {
      type: 'object',
      properties: { section: { type: 'string', enum: SECTIONS, description: '小节名' } },
      required: ['section'], additionalProperties: false,
    },
    run: toolGet,
  },
  {
    name: 'machine_search',
    description: '全文搜关键词，返回小节、行号、命中行与上下文（最多 40 条）。问「某个路径/端口/版本/命令在这台机器上是什么」时先用它，不要凭记忆回答；section 可限定单节，context 默认 1 行。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词，大小写不敏感' },
        section: { type: 'string', enum: SECTIONS, description: '只在某一节里搜（可省略）' },
        context: { type: 'integer', minimum: 0, maximum: 5, description: '上下文行数，默认 1' },
      },
      required: ['query'], additionalProperties: false,
    },
    run: toolSearch,
  },
  {
    name: 'machine_append',
    description: '往某一节末尾追加一条带日期与来源的事实，同时把该节首行的「复核：日期」改成当天。实测得到的路径、版本、端口、坑，当回合就记回来，不要只留在对话里。',
    inputSchema: {
      type: 'object',
      properties: {
        section: { type: 'string', enum: SECTIONS },
        fact: { type: 'string', description: '一句事实，写读数或结论' },
        source: { type: 'string', description: '来源：命令、读数或用户原话（可省略但要尽量给）' },
      },
      required: ['section', 'fact'], additionalProperties: false,
    },
    run: toolAppend,
  },
];

function textResult(s) {
  return { content: [{ type: 'text', text: s }] };
}

function handle(method, params) {
  switch (method) {
    case 'initialize': {
      const want = params && params.protocolVersion;
      const version = SUPPORTED.includes(want) ? want : LATEST_PROTOCOL_VERSION;
      return {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: [
          '这台机器的说明（机型、目录约定、运行时版本、端口、网络链路、踩过的坑、项目清单）。',
          '规矩：回答「这台机器上 X 在哪 / 是什么版本 / 走哪个端口 / 能不能用」之前，先 machine_search 查，不许凭印象猜；',
          '动手改环境前先确认路径与端口，改完把新读数用 machine_append 记回对应小节，不把事实留在对话里。',
          '查不到就说查不到，不要拿常识顶替。',
        ].join(''),
      };
    }
    case 'ping':
      return {};
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const name = params && params.name;
      const t = TOOLS.find((x) => x.name === name);
      if (!t) throw new Error('未知工具：' + name);
      try {
        return textResult(t.run(params.arguments || {}));
      } catch (e) {
        // 任何异常文本都抹掉本机路径：文件系统结构不外传给调用方
        return { content: [{ type: 'text', text: 'ERROR ' + scrub(e && e.message ? e.message : e) }], isError: true };
      }
    }
    case 'resources/list':
      return { resources: [] };
    case 'prompts/list':
      return { prompts: [] };
    default: {
      const err = new Error('Method not found: ' + method);
      err.code = -32601;
      throw err;
    }
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const raw = line.trim();
  if (raw === '') return;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    fail(null, -32700, 'Parse error');
    return;
  }
  const isNotification = !('id' in msg);
  try {
    const result = handle(msg.method, msg.params);
    if (!isNotification) reply(msg.id, result);
  } catch (e) {
    const code = e && e.code ? e.code : -32603;
    if (!isNotification) fail(msg.id, code, String(e && e.message ? e.message : e));
    else log('notification error:', e && e.message);
  }
});
rl.on('close', () => process.exit(0));
process.on('uncaughtException', (e) => log('uncaught:', e && e.stack));
process.on('unhandledRejection', (e) => log('unhandled:', e));

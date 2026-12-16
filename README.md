# machine-facts

把一份「机器说明」拆成若干 markdown 小节，用 [MCP](https://modelcontextprotocol.io) 工具给 agent 查与记。

一句话分工：**agent 只调工具，服务怎么读文件、数据放哪里，都由服务自己处理。**

零依赖（只用 Node 内置模块），stdio 传输，不监听端口、不常驻后台。

## 它解决什么

给 agent 用的「本机说明」通常是几份笔记：机型与目录、运行时版本、端口、网络链路、踩过的坑、项目清单。
放在仓库里人看着舒服，但 agent 每次都要整份读，既费上下文又容易读旧。

这个服务把同样的 markdown 文件包装成六个工具。数据是唯一事实源，工具只是读写入口。

## 工具清单

| 工具 | 作用 | 只读 | 幂等 |
|---|---|---|---|
| `machine_rules` | 读全局规则 `RULES.md` 正文（每次现读磁盘；文件缺失或为空时报 `rules_unavailable`，不带路径） | 是 | 是 |
| `machine_sections` | 列各小节状态：标题、字节数、行数、复核日期、距今天数、是否过期/未复核/缺失/不可读 | 是 | 是 |
| `machine_get` | 读一整节（含正文与内容 hash；单节超上限直接报错，不截断） | 是 | 是 |
| `machine_search` | 全文搜关键词，返回小节、行号、命中行与上下文 | 是 | 是 |
| `machine_append` | 往某节末尾追加一条带日期、类别、来源的事实（可用 `expected_hash` 防覆盖别人刚改的内容） | 否 | **否** |
| `machine_init` | 创建缺失的小节文件（不覆盖、可重复调用） | 否 | 是 |

- 只有追加，没有删除、清空、整节覆盖的工具。
- `machine_append` **不是幂等的**：同一天、同事实、同来源、同类别会返回 `already_exists: true` 不写入；换一天重试会再写一条。注解里 `idempotentHint` 因此是 `false`，客户端重试时要自己判断。
- `machine_init` 是幂等的：已存在的文件一律跳过。
- 追加只写一行，且**不会刷新整节的复核日期**。
- 只有 `machine_append` 会改文件；`machine_init` 只创建缺失文件，已有文件一律跳过。

## 全局规则 RULES.md

`RULES.md` 是跨 agent 的全局规则正文（人直接改）。实际读取位置固定为 **`<MACHINE_ROOT>/RULES.md`**：

- 不设 `MACHINE_ROOT` 时，`MACHINE_ROOT` 就是 `server.mjs` 所在目录，默认读仓库根目录的 `RULES.md`；
- 设了 `MACHINE_ROOT`（例如指到独立的数据仓库）时，只读该目录下的 `RULES.md`；仓库自带的 `RULES.md` 不会自动生效，要让它生效就把文件放到数据目录根下；
- 不提供单独的 `MACHINE_RULES_FILE` 环境变量：规则与数据共用根目录，避免出现「数据目录换了、规则还读旧路径」的分叉；需要不同规则就换根目录里的文件。

读取安全性：`RULES.md` 必须是普通文件；符号链接（含 Windows junction）一律拒绝，读取用同一个文件描述符做前后 `fstat`，读取期间被改写就返回 `content_changed`，不返回可能不完整的正文；错误文本不带绝对路径。文件缺失（`not_found`）、为空（`rules_empty`）、不可读（`unreadable`）等分类会保留在读取结果和 `machine_rules` 的结构化错误里。

### 三种「下发规则」方式的区别

1. **初始化注入（`initialize` 的 `instructions`）**：客户端连接并调用 `initialize` 时，服务现读一次磁盘，返回「RULES.md 正文 + 分隔线 + 本服务用法」。如果文件缺失、为空、不可读或被拒绝，不会伪装成功：`instructions` 会明确写出全局规则未能加载，并提示在成功读到规则前不要宣称已经收到全局规则；服务照常初始化。注意这是**握手时的一次性快照**，客户端不使用返回值就等于没收到。
2. **工具现读（`machine_rules`）**：每次调用现读磁盘，返回 `{ text, bytes, modified }`；改完文件下一次调用立即生效，不用重启服务。文件缺失或不可读时返回 `isError: true`，`structuredContent.error.code` 为 `rules_unavailable`，并带具体 `reason`（`not_found` / `rules_empty` / `unreadable` / `symlink_rejected` / `not_a_file` / `content_changed` 等）。
3. **宿主每轮注入**：MCP 服务端无法强制 Agent Host 在每次模型请求前调用 `machine_rules`。要每轮拿到最新规则，必须由宿主自己在组系统提示词前调用 `machine_rules` 并把返回正文追加进去；只把 `initialize.instructions` 缓存下来属于「连接时快照」，不是每轮现读。本服务只保证前两项，不宣称具备跨 Host 的强制注入能力。

## 安装与运行

需要 Node.js 22 或更高版本（`package.json` 的 `engines.node` 为 `>=22`）。实测与 CI 范围：

- **Windows 10（19044）+ Node.js 26.13.1**：本地 `npm test` / `npm run smoke` / `npm run doctor` 全量跑过；
- **CI（`.github/workflows/test.yml`）**：在 `ubuntu-latest` 上以 Node `22` / `24` / `26` 三个版本运行 `npm test`（零第三方依赖，不需要 lockfile）；
- Linux / macOS 本地未实测：`O_NOFOLLOW`、`fs.rmSync` 目录语义、`process.kill(pid, 0)` 行为都写成跨平台，
  CI 负责在 Ubuntu 上持续验证；符号链接测试在无权限账户上会标 `skip` 而不是假装通过。

```bash
node server.mjs        # 从 stdin 读 JSON-RPC，向 stdout 写响应；日志走 stderr
npm test               # node:test：单元 / stdio 端到端 / 多进程锁 / 协议 / 边界 / doctor
npm run smoke          # 一条命令走主路径，逐条 ok/FAIL
npm run doctor         # 只读体检，见下文
```

五分钟接上：

```bash
# 1) 建数据目录并初始化七个小节
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"machine_init","arguments":{}}}' \
  | MACHINE_ROOT=/你的/数据目录 node server.mjs

# 2) 体检，确认没有 ERROR
MACHINE_ROOT=/你的/数据目录 node doctor.mjs

# 3) 把 server.mjs 的绝对路径写进客户端的 mcpServers（下面有 Pi 的样板）
```

## 接到 MCP 客户端

任何支持 `mcpServers` 的客户端（Claude Desktop / Claude Code / pi 等）：

```json
{
  "mcpServers": {
    "machine-facts": {
      "command": "node",
      "args": ["/绝对路径/server.mjs"],
      "env": { "MACHINE_ROOT": "/绝对路径/数据目录" }
    }
  }
}
```

- `command` 写成可执行文件本身（`node`），不要写 `node server.mjs` 这种整串。
- 不配 `MACHINE_ROOT` 时，数据目录默认是 `server.mjs` 所在目录（其下 `references/`）。
- 工具名前缀由客户端决定，例如 `mcp__machine-facts__machine_search`。

### Pi 配置（推荐 direct）

`~/.pi/agent/mcp.json`（Windows：`C:\Users\<你>\.pi\agent\mcp.json`）：

```json
{
  "mcpServers": {
    "machine": {
      "command": "C:/绝对路径/node.exe",
      "args": ["C:/绝对路径/server.mjs"],
      "env": { "MACHINE_ROOT": "C:/绝对路径/数据目录" },
      "exposure": "direct",
      "timeout": 60,
      "description": "本机事实库：路径、版本、端口、坑、项目清单"
    }
  }
}
```

为什么是 `direct`：只有 6 个工具、调用频繁，`direct` 直接把工具声明给模型，一问就能调；
`codemode` 适合工具很多、要先筛再调的；`deferred` 要先搜一次才看得见工具，本项目用不上。

检查：命令行 `pi mcp list`（状态、工具数、错误），交互界面 `/mcp`（看状态、重连、改 exposure）。
改了 `server.mjs` 或 `mcp.json` 后需要 `/reload` 或新会话，MCP 进程才会重启。

**同一个 `server.mjs` 可以被多个客户端共用**：每个客户端各拉一个进程，锁机制负责让它们不互相踩。

## 数据格式

`references/<小节>.md`，一个小节一个文件，纯文本、可 git 追踪。

```markdown
# core — 机型与目录（复核：2026-01-31）

| 项 | 值 |
|---|---|
| 用户目录 | `/home/me` |
| 运行时 | Node 22 / Python 3.13 |

- 2026-02-01 [measured] 某条实测事实（来源：`node --version` → v22.11.0）
```

### kind：来源分类（必填）

| kind | 含义 | 例子 |
|---|---|---|
| `measured` | 自己跑命令、看读数得到的 | `node --version` 输出 v26.13.1 |
| `user_reported` | 用户明确提供或确认的 | 用户说「这台机器只有 C 盘」 |
| `documented` | 官方文档等明确来源 | Node.js 官方文档写明 18 起支持 ESM |

`kind` 没有默认值，必须显式给——否则用户提供的信息容易被误标成实测事实。

### source：可追溯来源

写「跑什么命令看到什么」「谁在什么时候说的」「哪个文档」。
不要写「互联网」「AI 判断」「未知」这类没有信息量的来源，服务会直接拒绝。
不要求 URL 格式。

### 复核日期与修改时间是两件事

- `verified`：首行的「复核：」日期，表示**整节都经过人工复核**。
- `modified`：文件最后修改时间，追加一条就会变。
- 追加不会改 `verified`；想标「整节复核过」，人工改首行日期。
- 无复核日期 → `verifiedStatus: "missing"`、`unverified: true`；日期非法 → `"invalid"`。
- 超过 `MACHINE_STALE_DAYS`（默认 30 天）→ `stale: true`。stale 不等于错，只是提醒先复核再引用。

### 事实冲突怎么处理

不引入事实数据库，规则很朴素：

- 同一配置可以有多条不同日期的历史观测，**新观测不删除旧观测**。
- 新观测也**不会自动刷新整节复核日期**。
- 最新一条不一定是当前状态；关键配置（版本、端口、路径）不确定时重新实测，再追加一条。
- 三个 `kind` 不能混用：用户说的不要写成 `measured`，文档里的不要写成实测。
- 需要作废旧结论时由人改：删旧行或加一句「已被 X 取代」。工具只追加，不会替你删。

### 搜索结果的边界

`machine_search` 命中只说明「这行字出现过」，不代表这条事实现在仍然成立。
引用前看该节在 `machine_sections` 里的 `stale` / `unverified` 状态；两者都不能直接当现状用。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MACHINE_ROOT` | 本文件所在目录 | 数据根目录，小节文件在其下的 `references/`，全局规则读其下的 `RULES.md` |
| `MACHINE_SECTIONS` | `core,tools,network,pitfalls,accounts,mcp,projects` | 小节列表；只允许小写字母开头，可含数字、`-`、`_`；非法值启动即报错 |
| `MACHINE_STALE_DAYS` | `30` | 复核日期超过多少天算过期，1–3650 |
| `MACHINE_LOCK_TIMEOUT_MS` | `5000` | 等锁超时（50–600000 ms），超时报 `lock_timeout`，不会绕过锁写入 |

同一台机器上给不同客户端配不同 `MACHINE_ROOT` 时，每个目录各自一套锁，互不影响。

## 并发写入与锁

同一小节的写入串行，不同小节并行。

- 锁是 `references/.<小节>.lock` **目录**：`mkdir` 是原子的独占创建，目录存在就代表有人持有，**绝不覆盖**。
- 持有者独占创建目录里的 `owner.json`（`wx`），写入 `{ pid, token, at }`，并全程开着这个句柄；
  释放前先核对 `owner.json` 里的 `token`——对不上就不删，避免误删已经被替换的锁。
- 写入流程：临时文件 `payload.tmp` 写在**锁目录里** → `fsync` → `rename` 覆盖小节文件。rename 覆盖是原子的，不存在半截文件。
- 等锁超过 `MACHINE_LOCK_TIMEOUT_MS` 返回 `lock_timeout`，**绝不越过锁写入**。

### 没有自动回收，残留锁要人工删

锁目录存在时，服务**不会**删除它，也不会移动它——不管它多旧、owner 进程是否还在。

理由很直接：任何「判断是残留 → 删掉」都有检查与动作之间的窗口，判断错一次就会删掉另一个进程正在用的锁，
那一次写入就丢了。所以本项目选择**宁可让你手动清一次**：

1. 进程被强杀或断电后，`references/.<小节>.lock` 会留着，之后的写入一直 `lock_timeout`；
2. 跑 `node doctor.mjs`，它会报 `[WARN] <小节>：持有者 pid N 已不存在，残留锁不会自动回收…`；
3. **确认没有服务进程在写这个目录**（关掉所有 MCP 客户端，或至少确认没有 `machine_append` 在跑）；
4. 手工删掉 `references/.<小节>.lock` 整个目录；
5. 再重试追加。

`owner.json` 缺失或损坏（比如创建到一半被杀）同样只报不修：doctor 报 `orphan`，同样人工确认后删目录。

压力测试在 `tests/lock.test.mjs`：8 个独立 Node 进程抢同一把锁、4 个进程的写入区间不重叠、
持有者被 `SIGKILL` 后残留锁不被抢占且只能人工恢复、多进程同时撞上残留锁时全部超时且谁都不删锁。

### 手工编辑与 MCP 写入

锁只管 MCP 进程之间；用户用编辑器直接改文件不受锁约束。所以：

- **本服务正在写同一小节时，不要同时手工编辑该文件**；
- 想避免覆盖别人刚写的内容，用乐观锁：先 `machine_get` 拿 `hash`，再把它作为 `expected_hash` 传给
  `machine_append`，服务持锁后重新读文件核对，不一致就返回 `content_conflict` 并且不写入；
- `hash` 是 sha256 的前 16 位，`expected_hash` 接受 16–64 位十六进制（前缀匹配即可）；
- 这只在**校验那一刻**发现已经发生的改动，不能阻止之后发生的编辑，也不是编辑器级互斥锁。

## 资源限制

| 项 | 上限 | 超限时 |
|---|---|---|
| 单节文件大小（get / append / search） | 2 MiB | get、append 明确报错；search 跳过该节并置 `truncated: true` |
| `machine_get` 返回正文 | 同上 | 不截断，报错让人先拆文件 |
| `machine_search` 返回条数 | 40 条 | `truncated: true`，`hits` 仍是总数 |
| `machine_search` 返回字符数 | 约 20000 | `truncated: true` |
| `machine_search` 的 `query` 长度 | 500 字符 | 参数错误 |
| `fact` / `source` 长度 | 2000 / 500 字符 | 参数错误 |
| 单条 stdio JSON-RPC 消息 | 256 KiB | 回 `-32600`「消息过大」，不进 `JSON.parse`，服务不退出 |
| doctor 提醒「异常大」 | 512 KiB | WARN（不影响读写） |

读取侧是**打开之后按 fd 判大小**：`open` → `fstat` 看 `size` → 最多读 `maxBytes + 1` 字节 →
再 `fstat` 复检。所以一个 5 GB 的文件也只会申请 2 MiB + 1 字节，不会先把整个文件读进内存。
doctor 走的是同一套读取函数，不存在「stat 之后文件突然变大就读爆」的窗口。

## 符号链接与访问边界

- 读和写都先 `lstat`：小节文件与 `RULES.md` 是符号链接（Windows 上 junction 也算）就**一律拒绝**，不跟随。
- 再做 `realpath` 兜一层：小节文件的真实路径必须落在 `references/` 的真实路径之内，`RULES.md` 必须落在 `MACHINE_ROOT` 的真实路径之内且是普通文件，否则拒绝。
- 拒绝而不是「假装隔离」：服务只认普通文件，符号链接换了人也能看出来。
- 小节名只能是 `[a-z][a-z0-9_-]*`，不能带路径分隔符，所以没法用小节名绕出去。
- 打开时还会带 `O_NOFOLLOW`：Linux/macOS 上符号链接会在 `open` 阶段直接失败（`ELOOP`）；
  **Windows 不支持这一位**（Node 接受但内核不拦），那边只靠上面的 `lstat` + `realpath`，
  代码里的 `OPEN_NOFOLLOW_SUPPORTED` 会如实反映当前平台到底是哪一层在起作用。
- 注意：Windows 创建 junction 不需要管理员权限，创建文件符号链接需要——测试里遇到没权限时会标 `skip` 而不是假装通过。

## 读取竞态

文件可能在打开之后被删、被换、被改、被占。读取的每一步都按下面处理：

- 读取前文件消失 → 各工具按「小节缺失」处理，`machine_append` 报错，**不会悄悄重建文件**。
- **读取期间文件变大**（fstat 之后长到上限以内）→ 缓冲区固定按 `maxBytes + 1` 分配，
  读循环一直读到 EOF，所以拿到的是完整内容，不会出现「只读到旧大小附近就返回」的静默截断。
- **读到 EOF 但文件比读到的长**、或读完 `fstat` 发现大小与实读字节数不一致 → 报
  `content_changed`，**不返回部分正文、也不返回 hash**；`machine_append` 因此不会拿残缺正文覆盖后半截。
- **读完复核时的 `fstat` 自身失败** → 报 `io_error`，不返回正文、hash 或字节数：
  没有复检就等于没有验证，不能拿读前的状态顶替。
- 读取期间文件变大且超过上限 → 报 `too_large`。
- 文件被换成目录或链接 → 报「不是普通文件」/「符号链接」，不崩。
- 非 UTF-8 字节、BOM、CRLF/LF 混合 → 能读，不抛异常。
- 权限变化 → 报 `io_error`，服务继续跑。
- `RULES.md` 复用同一套 fd 读取与前后 `fstat` 复检：读前/读后大小或时间戳不一致时报 `content_changed`，不返回正文。
- **检测不到的情况**：等长的原地改写（改完大小不变），以及读完到返回之间的改动。
  这类仍属于「手工编辑与 MCP 写入」的已知边界，靠 `expected_hash` 在写入侧兜，不是读取能解决的。

## doctor

只读体检，不启动 MCP 服务，不删任何文件，**会显示真实数据路径**（它是本机 CLI 工具，不是 MCP 返回）。

```bash
node doctor.mjs            # 或 npm run doctor；看 MACHINE_ROOT 指向哪
```

检查项：缺节、空文件、标题错、标题与文件名不一致、复核日期非法、复核日期在未来、未复核、过期、
文件超过读取上限、重复事实、未知 `kind`、格式异常的事实行、符号链接与 junction、残留临时文件，
以及锁的四种状态：

| 锁状态 | 判定 | 等级 | 处置 |
|---|---|---|---|
| `active` | `owner.json` 可读，PID 还活着 | INFO | 正常持有中，等它写完 |
| `stale` | `owner.json` 可读，PID 已不存在 | WARN | 确认没有进程在写后，手工删锁目录 |
| `orphan` | `owner.json` 缺失/损坏/字段不全 | WARN | 同上 |
| `broken` | 锁路径不是目录，或无法访问 | ERROR | 同上，并检查是不是别的文件占了名字 |

另外会以 `INFO` 提示数据目录里的其它隐藏残留：`.mf-tmp-*`（写入中断的临时文件）、
旧版锁隔离目录 `.xxx.lock.claim-*`、以及不认识的隐藏文件。

doctor 只报告、不修复：不删锁、不去重、不改文件。

- 每条带等级：`ERROR` / `WARN` / `INFO`。
- 普通 Markdown 表格、标题、段落不会被当成损坏（以 `|` 开头的行、不以 `- YYYY-MM-DD` 开头的列表都不算事实行）。
- 不会自动修、不会自动删锁、不会自动去重。

| 退出码 | 含义 |
|---|---|
| `0` | OK：没有 ERROR，也没有 WARN |
| `1` | WARN：缺节、过期、未复核、重复、异常大文件、`stale`/`orphan` 锁、残留临时文件 |
| `2` | ERROR：标题错、日期非法或在未来、符号链接越界、未知 kind、事实行格式异常、`broken` 锁、文件超上限 |
| `3` | 配置错误（环境变量非法） |

## 常见错误

| 报错片段 | 含义 | 怎么办 |
|---|---|---|
| `kind 必填` | 没给 `kind` | 补上 `measured` / `user_reported` / `documented` |
| `source 要写可追溯的来源` | 写了「互联网」「AI 判断」这类 | 换成命令、读数、用户原话或文档名 |
| `正在被其它进程写入，等锁超时` | 别人在写同一小节，或残留了锁目录 | 稍后重试；一直超时跑 doctor，按 `stale`/`orphan` 提示确认后手工删锁 |
| `content_conflict` / `已被改动（hash 不一致）` | 传了 `expected_hash`，但文件在这之后被改过 | 重新 `machine_get` 拿新 hash 再追加 |
| `content_changed` / `读取过程中被改写` | 读到一半文件大小变了，本次没有返回正文 | 直接重试；编辑器保存完再读 |
| `小节不可用：X（文件不存在…）` | 该节还没建 | `machine_init` |
| `超过上限` | 单节文件 > 2 MiB | 人工拆成多节 |
| `符号链接或 junction` | 小节文件是链接 | 换成普通文件 |
| `权限不足` / `磁盘空间不足` | init 写不进去 | 检查目录权限与磁盘 |

所有错误文本都经过脱敏：数据目录、盘符路径一律换成「（数据目录）」或「（本机路径）」。

## 备份与数据管理

数据就是几个 markdown 文件：

```bash
cp -r references /path/to/backup/            # 直接拷
git init && git add references && git commit # 或单独一个数据仓库
```

推荐：**代码一个仓库、数据一个仓库**，用 `MACHINE_ROOT` 指过去。本仓库 `.gitignore` 只放行
`references/README.md`，其它小节文件不入库——那是使用者的机器信息。

恢复：把文件拷回 `references/` 即可，服务下次读取就是新内容（没有索引、没有缓存）。
崩溃后留下的 `.<小节>.lock` 目录和 `.mf-tmp-*` 文件**不会被自动回收**：先跑 doctor 看它是 `stale` 还是 `orphan`，
确认没有 MCP 客户端在写这个数据目录后手工删掉。

不要把密码、API Key、Token 写进任何小节；工具不校验内容，只能靠人守住。

## 为什么不回路径

调用方不需要知道数据存在哪。这个服务在四处挡掉了本机路径：

1. 工具描述里不写数据目录；
2. 返回值里不带文件路径（只给小节名、行号、内容、内容 hash）；
3. 异常文本统一过 `scrub`：数据目录 → 「（数据目录）」，其它盘符路径 → 「（本机路径）」；
4. `structuredContent` 与文本走同一套脱敏，不存在「文本干净、结构化里带路径」的口子。

## 已知边界

- 一次调用只读一个文件，`machine_search` 不做索引；几万行以内够用，再大该换检索方案。
- `machine_append` 是「读全文、追加、整份写回」，锁保证不丢记录，但大文件会慢一些（上限 2 MiB）。
- 只支持 stdio 传输；要 HTTP 自己套一层。
- 只校验「能不能写」，不判断内容真假：写进来的东西对不对，靠 `kind` 和事后复核。
- 锁**不会自动回收**：进程被强杀或断电后会留下锁目录，必须人工确认后删除。这是有意的取舍（宁可拒绝写入，不删别人的锁）。
- 锁语义只依赖「`mkdir` 原子独占」和「核对 `owner.json` 的 token」，没有用到平台特有行为；
  但只在 Windows 上实跑过，Linux / macOS 未验证。
- 锁目录在 `references/` 里，所以**数据目录必须可写**；只读挂载时只能读，写会报 `lock_failed`。
- `expected_hash` 只能发现「校验那一刻已经发生」的改动，不阻止之后发生的编辑，也不是编辑器锁。
- MCP 服务端只能在 `initialize` 返回 `instructions`、在调用 `machine_rules` 时现读；不能强制客户端每轮调用或把正文注入系统提示词，每轮注入是宿主责任。
- stdio 是逐行读的：超长消息会被 `readline` 先缓冲整行再被我们拒绝（不会进 `JSON.parse`），
  所以上限保护的是解析与服务生命周期，不是进程内存；需要硬性内存上限就在客户端侧截断。
- 不防御本机上有文件系统写权限的恶意进程：它能直接改数据文件、删锁目录，服务只保证自己不误删、不误覆盖。

## 目录

```
server.mjs            服务本体（零依赖，可直接运行）
doctor.mjs            只读体检
smoke.mjs             一条命令走主路径的自检
RULES.md              全局规则正文（默认从 <MACHINE_ROOT>/RULES.md 读取；initialize.instructions 与 machine_rules 都读它）
tests/                node:test：facts / server / concurrency / lock / protocol / guards / doctor
references/README.md  数据格式说明（真正的数据文件被 .gitignore 排除）
```

## 许可

未声明许可证。若要对外复用，请先加一个明确的许可证文件。

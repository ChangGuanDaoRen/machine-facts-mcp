# machine-facts

把一份「机器说明」拆成若干 markdown 小节，用 [MCP](https://modelcontextprotocol.io) 工具给 agent 查与记。

一句话分工：**agent 只调工具，服务怎么读文件、数据放哪里，都由服务自己处理。**

零依赖（只用 Node 内置模块），stdio 传输，不监听端口、不常驻后台。

## 它解决什么

给 agent 用的「本机说明」通常是几份笔记：机型与目录、运行时版本、端口、网络链路、踩过的坑、项目清单。
放在仓库里人看着舒服，但 agent 每次都要整份读，既费上下文又容易读旧。

这个服务把同样的 markdown 文件包装成五个工具。数据是唯一事实源，工具只是读写入口。

## 工具清单

| 工具 | 作用 | 只读 | 幂等 |
|---|---|---|---|
| `machine_sections` | 列各小节状态：标题、字节数、行数、复核日期、距今天数、是否过期/未复核/缺失/不可读 | 是 | 是 |
| `machine_get` | 读一整节（含正文与内容 hash；单节超上限直接报错，不截断） | 是 | 是 |
| `machine_search` | 全文搜关键词，返回小节、行号、命中行与上下文 | 是 | 是 |
| `machine_append` | 往某节末尾追加一条带日期、类别、来源的事实 | 否 | **否** |
| `machine_init` | 创建缺失的小节文件（不覆盖、可重复调用） | 否 | 是 |

- 只有追加，没有删除、清空、整节覆盖的工具。
- `machine_append` **不是幂等的**：同一天、同事实、同来源、同类别会返回 `already_exists: true` 不写入；换一天重试会再写一条。注解里 `idempotentHint` 因此是 `false`，客户端重试时要自己判断。
- `machine_init` 是幂等的：已存在的文件一律跳过。
- 追加只写一行，且**不会刷新整节的复核日期**。

## 安装与运行

需要 Node.js 18 或更高版本（Windows + Node 26 实测）。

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

为什么是 `direct`：只有 5 个工具、调用频繁，`direct` 直接把工具声明给模型，一问就能调；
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
| `MACHINE_ROOT` | 本文件所在目录 | 数据根目录，小节文件在其下的 `references/` |
| `MACHINE_SECTIONS` | `core,tools,network,pitfalls,accounts,mcp,projects` | 小节列表；只允许小写字母开头，可含数字、`-`、`_`；非法值启动即报错 |
| `MACHINE_STALE_DAYS` | `30` | 复核日期超过多少天算过期，1–3650 |
| `MACHINE_LOCK_TIMEOUT_MS` | `5000` | 等锁超时，50–600000 |
| `MACHINE_LOCK_STALE_MS` | `30000` | 锁多久没动静算持有者已死，50–600000 |

同一台机器上给不同客户端配不同 `MACHINE_ROOT` 时，每个目录各自一套锁，互不影响。

## 并发写入与锁

同一小节的写入串行，不同小节并行。

- 锁是 `references/.<小节>.lock` **目录**，里面 `owner.json` 由持有者独占创建并**全程开着一个句柄**。
- Windows 上只要这个句柄在，系统就拒绝把该目录 rename 走（`EPERM`），所以「rename 抢占成功」等价于「持有者已经不在了」。这是回收残留锁的唯一安全依据。
- 抢占做法：把整个旧锁目录 `rename` 到唯一名字 → 删掉 → 重新建锁。持有者就算还没死透，之后写入的临时文件也落在被隔离的旧目录里，不会污染新锁。
- 持有者还活着时，**即使锁很久没动也不抢**，老老实实等到超时并报 `lock_timeout`。
- 写入流程：临时文件 `payload.tmp` 写在**锁目录里** → `fsync` → `rename` 覆盖小节文件。rename 覆盖是原子的，不存在半截文件。
- 进程中途被杀：锁目录和里面的临时文件会留下，doctor 能看到；下一次写入自动回收。

压力测试在 `tests/lock.test.mjs`：8 个独立 Node 进程抢同一把锁、4 个进程写入区间不重叠、持有者被 `SIGKILL` 后恢复、多进程同时判定过期锁只有一个抢到。

## 资源限制

| 项 | 上限 | 超限时 |
|---|---|---|
| 单节文件大小（get / append / search） | 2 MiB | get、append 明确报错；search 跳过该节并置 `truncated: true` |
| `machine_get` 返回正文 | 同上 | 不截断，报错让人先拆文件 |
| `machine_search` 返回条数 | 40 条 | `truncated: true`，`hits` 仍是总数 |
| `machine_search` 返回字符数 | 约 20000 | `truncated: true` |
| `fact` / `source` 长度 | 2000 / 500 字符 | 参数错误 |
| doctor 提醒「异常大」 | 512 KiB | WARN（不影响读写） |

doctor 先 `stat` 再决定要不要读正文，超过 2 MiB 的文件它只报大小不读内容。

## 符号链接与访问边界

- 读和写都先 `lstat`：小节文件是符号链接（Windows 上 junction 也算）就**一律拒绝**，不跟随。
- 再做 `realpath` 兜一层：真实路径必须落在 `references/` 的真实路径之内，否则拒绝。
- 拒绝而不是「假装隔离」：服务只认普通文件，符号链接换了人也能看出来。
- 小节名只能是 `[a-z][a-z0-9_-]*`，不能带路径分隔符，所以没法用小节名绕出去。
- 注意：Windows 创建 junction 不需要管理员权限，创建文件符号链接需要——测试里遇到没权限时会标 `skip` 而不是假装通过。

## 读取竞态

文件可能在 `stat` 之后被删、被换、被改、被占：

- 读取前文件消失 → 各工具按「小节缺失」处理，`machine_append` 报错，**不会悄悄重建文件**。
- 读到一半文件变短/变空 → 按实际读到的字节返回，`machine_get` 带 `hash` 便于判断是不是你说的那一版。
- 文件被换成目录或链接 → 报「不是普通文件」/「符号链接」，不崩。
- 非 UTF-8 字节、BOM、CRLF/LF 混合 → 能读，不抛异常。
- 权限变化 → 报 `io_error`，服务继续跑。

## doctor

只读体检，不启动 MCP 服务，不删任何文件，**会显示真实数据路径**（它是本机 CLI 工具，不是 MCP 返回）。

```bash
node doctor.mjs            # 或 npm run doctor；看 MACHINE_ROOT 指向哪
```

检查项：缺节、空文件、标题错、标题与文件名不一致、复核日期非法、复核日期在未来、未复核、过期、异常大文件、重复事实、未知 `kind`、格式异常的事实行、符号链接越界、残留锁（含损坏的锁）、残留临时文件。

- 每条带等级：`ERROR` / `WARN` / `INFO`。
- 普通 Markdown 表格、标题、段落不会被当成损坏（以 `|` 开头的行、不以 `- YYYY-MM-DD` 开头的列表都不算事实行）。
- 不会自动修、不会自动删锁、不会自动去重。

| 退出码 | 含义 |
|---|---|
| `0` | OK：没有 ERROR，也没有 WARN |
| `1` | WARN：缺节、过期、未复核、重复、异常大文件、残留锁/临时文件 |
| `2` | ERROR：标题错、日期非法或在未来、符号链接越界、未知 kind、事实行格式异常、锁损坏 |
| `3` | 配置错误（环境变量非法） |

## 常见错误

| 报错片段 | 含义 | 怎么办 |
|---|---|---|
| `kind 必填` | 没给 `kind` | 补上 `measured` / `user_reported` / `documented` |
| `source 要写可追溯的来源` | 写了「互联网」「AI 判断」这类 | 换成命令、读数、用户原话或文档名 |
| `正在被其它进程写入，等锁超时` | 别人在写同一小节 | 稍后重试；一直超时跑 doctor 看残留锁 |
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
残留的 `.xxx.lock` 目录和 `.mf-tmp-*` 文件可以直接删（确认没有进程在写），doctor 会指出来。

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
- 锁的回收依赖「持有者开着 owner.json 句柄」这一 Windows 语义；在别的平台上这是同一套代码，但没做过实测。
- 锁目录在 `references/` 里，所以**数据目录必须可写**；只读挂载时只能读，写会报 `lock_failed`。

## 目录

```
server.mjs            服务本体（零依赖，可直接运行）
doctor.mjs            只读体检
smoke.mjs             一条命令走主路径的自检
tests/                node:test：facts / server / concurrency / lock / protocol / guards / doctor
references/README.md  数据格式说明（真正的数据文件被 .gitignore 排除）
```

## 许可

未声明许可证。若要对外复用，请先加一个明确的许可证文件。

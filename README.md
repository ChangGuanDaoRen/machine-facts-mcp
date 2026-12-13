# machine-facts

把一份「机器说明」拆成若干 markdown 小节，用 [MCP](https://modelcontextprotocol.io) 工具给 agent 查与记。

一句话分工：**agent 只调工具，服务怎么读文件、数据放哪里，都由服务自己处理。**

零依赖（只用 Node 内置模块），stdio 传输，不监听端口、不常驻后台。

## 它解决什么

给 agent 用的「本机说明」通常是几份笔记：机型与目录、运行时版本、端口、网络链路、踩过的坑、项目清单。
放在仓库里人看着舒服，但 agent 每次都要整份读，既费上下文又容易读旧。

这个服务把同样的 markdown 文件包装成五个工具：

| 工具 | 作用 | 只读 |
|---|---|---|
| `machine_sections` | 列出各小节状态：标题、字节数、行数、复核日期、最后修改时间、距今天数、是否过期/未复核/缺失 | 是 |
| `machine_get` | 读一整节（含正文） | 是 |
| `machine_search` | 全文搜关键词，返回小节、行号、命中行与上下文（最多 40 条） | 是 |
| `machine_append` | 往某节末尾追加一条带日期与来源的事实 | 否 |
| `machine_init` | 创建缺失的小节文件（不覆盖、可重复调用） | 否 |

追加只写一行，且**不会刷新整节的复核日期**：复核日期表示「整节都核对过」，只有人复核后才改。

## 安装与运行

需要 Node.js 18 或更高版本。

```bash
node server.mjs
```

进程从 stdin 读 JSON-RPC，向 stdout 写响应，不打印别的东西（日志走 stderr）。

一次完整的自检与体检：

```bash
npm test          # node:test，单元 + stdio 端到端 + 多进程并发
npm run smoke     # 一条命令走主路径，逐条 ok/FAIL
npm run doctor    # 只读体检：缺节/过期/无效日期/重复/异常文件
```

`doctor` 只读，不会启动 MCP 服务，也不会改数据。

## 初始化数据

新数据目录是空的，先让服务把小节文件建出来：

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"machine_init","arguments":{}}}' \
  | node server.mjs
```

也可以从 agent 侧直接调 `machine_init`（省略 `sections` 表示全部，指定数组表示只建这几个）。
已有文件永远不会被覆盖，重复调用只是把已有小节列进 `skipped`。

## 接到 MCP 客户端

以 Claude Desktop / Claude Code / pi 等支持 `mcpServers` 的客户端为例：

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

- `command` 要写成可执行文件本身（`node`），不要写成 `node server.mjs` 这种整串命令。
- 不配 `MACHINE_ROOT` 时，数据目录默认是本文件所在的目录。
- 客户端里的工具名会是 `mcp__machine-facts__machine_search` 这类形式，前缀由客户端决定。

### pi 的配置与检查

pi 的用户级配置文件是 `~/.pi/agent/mcp.json`（Windows：`C:\Users\<你>\.pi\agent\mcp.json`）：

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

检查连接：命令行 `pi mcp list`（打印每个服务器的状态、工具数、错误），交互界面里用 `/mcp`（看状态、工具清单、重连、改 exposure）。

为什么推荐 `exposure: "direct"`：本项目只有 5 个工具、用得很频繁，`direct` 会把工具直接声明给模型，一问就能调；
`codemode` 适合工具很多、需要先用脚本筛选再调的服务，本项目用不上。`deferred` 则要先搜一次才能看到工具。

模型方面：本项目不做任何模型适配，只要客户端支持 MCP 与工具调用即可。
DeepSeek 官方 API 的模型名与是否支持工具调用，以你所用 provider 的 `/v1/models` 返回为准，不要照抄文档里的旧名字。

## 数据格式

数据目录下是 `references/<小节>.md`，一个小节一个文件，纯文本、可 git 追踪。

首行写成 `# 标题（复核：YYYY-MM-DD）`，工具会把日期读出来：

```markdown
# core — 机型与目录（复核：2026-01-31）

| 项 | 值 |
|---|---|
| 用户目录 | `/home/me` |
| 运行时 | Node 22 / Python 3.13 |
```

`machine_append` 追加的行形如：

```markdown
- 2026-02-01 [measured] 某条实测事实（来源：命令与读数）
```

`[measured]` 是可信来源分类：

| kind | 含义 |
|---|---|
| `measured` | 自己跑命令、看读数得到的结果（默认值） |
| `user_reported` | 用户明确提供或确认的信息 |
| `documented` | 官方文档等明确来源 |

老格式（没有 `[kind]` 的那行）照样能读，搜索不受影响，不会强制迁移。

### 复核日期与修改时间是两件事

- `verified`：首行的「复核：」日期，表示**整节都经过完整复核**。
- `modified`：文件最后修改时间，追加一条就会变。
- 追加不会改 `verified`；想标「整节复核过」，人工改首行日期。
- 没有复核日期的节在 `machine_sections` 里是 `unverified: true`，日期写错的是 `verifiedStatus: "invalid"`。
- 超过 `MACHINE_STALE_DAYS`（默认 30 天）标 `stale`；stale 不等于错，只是提醒你先复核再引用。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MACHINE_ROOT` | 本文件所在目录 | 数据根目录，小节文件在其下的 `references/` |
| `MACHINE_SECTIONS` | `core,tools,network,pitfalls,accounts,mcp,projects` | 小节列表，逗号分隔；只允许小写字母、数字、`-`、`_`；有非法名时启动即报错，不静默过滤 |
| `MACHINE_STALE_DAYS` | `30` | 复核日期超过多少天算过期，必须是 1–3650 的整数 |

## 备份与数据管理

数据就是几个 markdown 文件，备份与迁移都很直接：

```bash
cp -r references /path/to/backup/            # 直接拷
git init && git add references && git commit  # 或单独一个数据仓库
```

推荐做法：**代码一个仓库、数据一个仓库**。用一个独立目录存数据，再通过 `MACHINE_ROOT` 指过去：

```json
"env": { "MACHINE_ROOT": "D:/machine-data" }
```

本仓库的 `.gitignore` 只放行 `references/README.md`，其它小节文件一律不入库——那是使用者的机器信息。
不要把密码、API Key、Token 写进任何小节；工具本身也不会校验这一点，只能靠人守住。

## 为什么不回路径

调用方不需要知道数据存在哪。这个服务在三处刻意挡掉了本机路径：

1. 工具描述里不写数据目录；
2. 返回值里不带文件路径（只给小节名、行号、内容）；
3. 任何异常文本都过一遍脱敏，把数据根目录替换成「（数据目录）」再返回。

## 并发与安全

- 同一小节写入用锁文件（`references/.<小节>.lock`）+ 同目录临时文件 + 原子替换，两个进程同时写不会丢记录；不同小节互不阻塞。
- 锁有超时（5 秒）与残留清理（30 秒未更新的锁视为进程已死）。
- 工具只追加：没有删除、清空或整节覆盖的工具。
- 同一天、同事实、同来源、同类别重复追加时返回 `already_exists: true`、`appended: false`，不重复写。

## 已知边界

- 一次调用只读一个文件，`machine_search` 不做索引；几万行以内够用，再大该换检索方案。
- `machine_append` 是「读全文、追加、整份写回」，锁保证了不丢记录，但大文件写入会慢一些。
- 只支持 stdio 传输；要 HTTP 传输得自己套一层。
- 只校验「能不能写」，不判断内容真假：写进来的东西对不对，靠 `kind` 和事后复核。

## 目录

```
server.mjs            服务本体（零依赖，可直接运行）
doctor.mjs            只读体检
smoke.mjs             一条命令走主路径的自检
tests/                node:test：单元 / stdio 端到端 / 多进程并发
references/README.md  数据格式说明（真正的数据文件被 .gitignore 排除）
```

## 许可

未声明许可证。若要对外复用，请先加一个明确的许可证文件。

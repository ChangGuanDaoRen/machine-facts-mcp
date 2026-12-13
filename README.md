# machine-facts

把一份「机器说明」拆成若干 markdown 小节，用 [MCP](https://modelcontextprotocol.io) 工具给 agent 查与记。

一句话分工：**agent 只调工具，服务怎么读文件、数据放哪里，都由服务自己处理。**

零依赖（只用 Node 内置模块），stdio 传输，不监听端口、不常驻后台。

## 它解决什么

给 agent 用的「本机说明」通常是几份笔记：机型与目录、运行时版本、端口、网络链路、踩过的坑、项目清单。
放在仓库里人看着舒服，但 agent 每次都要整份读，既费上下文又容易读旧。

这个服务把同样的 markdown 文件包装成四个工具：

| 工具 | 作用 |
|---|---|
| `machine_sections` | 列出小节、标题、字节数、复核日期；缺文件标 `missing`，超过 30 天未复核进 `stale` |
| `machine_get` | 读一整节 |
| `machine_search` | 全文搜关键词，返回小节、行号、命中行与上下文（最多 40 条） |
| `machine_append` | 往某节末尾追加一条带日期与来源的事实，并把该节首行的「复核：日期」改成当天 |

agent 按需查一节或搜一个词，比整份读省得多；发现新事实就当场写回，不必等会话结束。

## 运行

需要 Node.js 18 或更高版本。

```bash
node server.mjs
```

进程从 stdin 读 JSON-RPC，向 stdout 写响应，不打印别的东西（日志走 stderr）。

### 接到 MCP 客户端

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

### 手工验证

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | node server.mjs
```

或者跑自带的冒烟测试（不需要数据文件，检查握手与工具清单，并确认响应里不含本机路径）：

```bash
node smoke.mjs
```

## 数据格式

数据目录下是 `references/<小节>.md`，一个小节一个文件，纯文本、可 git 追踪。

首行写成 `# 标题（复核：YYYY-MM-DD）` 即可让工具读出复核日期：

```markdown
# core — 机型与目录（复核：2026-01-31）

| 项 | 值 |
|---|---|
| 用户目录 | `/home/me` |
| 运行时 | Node 22 / Python 3.13 |
```

`machine_append` 追加的行形如：

```markdown
- 2026-02-01 某条实测事实（来源：命令与读数）
```

小节名默认是 `core`、`tools`、`network`、`pitfalls`、`accounts`、`mcp`、`projects`，可以用环境变量改成自己的一套。

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MACHINE_ROOT` | 本文件所在目录 | 数据根目录，小节文件在其下的 `references/` |
| `MACHINE_SECTIONS` | `core,tools,network,pitfalls,accounts,mcp,projects` | 小节列表，逗号分隔；只允许小写字母、数字、`-`、`_` |

## 为什么不回路径

调用方不需要知道数据存在哪。这个服务在三个地方刻意挡掉了本机路径：

1. 工具描述里不写数据目录；
2. 返回值里不带文件路径（只给小节名、行号、内容）；
3. 任何异常文本都过一遍 `scrub()`，把数据根目录替换成「（数据目录）」再返回。

好处是上下文里不出现本机目录结构，agent 也不会绕过工具去直接改文件。

## 已知边界

- 一次调用只读一个文件，`machine_search` 不做索引；几万行以内够用，再大该换检索方案。
- `machine_append` 是「读全文、改首行、追加、整份写回」，多进程同时写同一节会互相覆盖。单 agent 使用没问题。
- 只支持 stdio 传输；要 HTTP 传输得自己套一层。

## 目录

```
server.mjs             服务本体（零依赖）
smoke.mjs              冒烟测试
references/README.md   数据格式说明（真正的数据文件被 .gitignore 排除）
```

## 许可

未声明许可证。若要对外复用，请先加一个明确的许可证文件。

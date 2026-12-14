# references/

真正的数据文件放在这里，一个小节一个文件：`core.md`、`tools.md`……

小节名由 `MACHINE_SECTIONS` 决定（默认 `core,tools,network,pitfalls,accounts,mcp,projects`）。

**这些文件不进版本库**：`.gitignore` 只放行本说明。机器信息该留在自己的仓库或本地，不该跟着工具一起发出去。

## 文件格式

首行写标题与复核日期：

```markdown
# core — 机型与目录（复核：2026-01-31）

| 项 | 值 |
|---|---|
| 用户目录 | `/home/me` |
| 运行时 | Node 22 / Python 3.13 |
```

之后随便写：表格、列表、段落都行。这里除了首行的复核日期，没有别的语法要求。

## 复核日期

- 只从**首行**解析，格式必须是真实的 `YYYY-MM-DD`。
- 表示**整节都核对过**，不是「最近追加过一行」。
- 没有日期 → `verifiedStatus: "missing"`、`unverified: true`。
- 日期写错（如 `2026-02-30`）→ `verifiedStatus: "invalid"`。
- 日期在未来 → doctor 报 ERROR（复核日期不能是「已复核」的未来）。
- 超过 `MACHINE_STALE_DAYS`（默认 30 天）→ `stale: true`。
- 改它只能靠人：`machine_append` 不会动这一行。

## 事实行

`machine_append` 追加的行：

```markdown
- 2026-02-01 [measured] 实测事实（来源：`node --version` → v22.11.0）
```

- 日期：追加当天（长驻服务跨午夜后自动换成新日期，一次调用内固定）。
- `[kind]`：必填，`measured` / `user_reported` / `documented`。
  - `measured`：自己跑命令、看读数得到的。
  - `user_reported`：用户明确提供或确认的。
  - `documented`：官方文档等明确来源。
- 末尾`（来源：…）`必填；`source` 写可追溯来源（命令与读数、用户原话、文档名），
  写「互联网」「AI 判断」「未知」会被拒绝。
- `fact` 与 `source` 都不能含换行、制表或控制字符；`source` 写「互联网」「AI 判断」这类无信息量来源会被拒绝。
- 追加时可以带 `expected_hash`（`machine_get` 返回的 hash）：文件在这之后被改过就返回 `content_conflict`，不写入。
- 老格式（没有`[kind]`）照样能读，doctor 会提醒「事实没有来源」但不会强改。

同一节里「同一天 + 同事实 + 同来源 + 同类别」视为重复，工具返回 `already_exists: true` 并不写入。
换一天再追加同样的内容会写成新的一条——**追加不是幂等的**，重试前先确认上一次到底成没成。

## 冲突与历史

同一配置可以有多条不同日期的观测，这是有意的：

- 新观测**不删除**旧观测，也不代表旧观测当时是错的。
- 新观测**不会**刷新整节复核日期。
- 最新一条不一定代表当前状态，关键配置不确定就重新实测。
- 要作废旧结论，由人改：删掉旧行，或在旧行后面补一句「已被 YYYY-MM-DD 那条取代」。

## 建节

不想手写空文件时，调 `machine_init`（或 `npm run doctor` 看缺哪些）。
它只会创建不存在的文件，已存在的一律跳过；新建的文件没有复核日期，等你写内容时一起定。

## 文件与锁

- 单节上限 2 MiB；超过就 `machine_get` / `machine_append` 直接报错，得人工拆分。
- 写入是「读全文 → 追加 → 原子替换」，同一小节串行、不同小节并行。
- 写入期间目录里会出现 `.<小节>.lock/`（锁目录）和里面的 `payload.tmp`，正常结束会自动消失。
- 进程被杀留下的锁目录**不会自动回收**：`npm run doctor` 会标成 `stale`（持有者已退出）或
  `orphan`（owner.json 缺失/损坏）。确认没有 MCP 客户端在写这个数据目录后，手工删掉
  `.<小节>.lock` 整个目录，再重试写入。
- 小节文件不能是符号链接或 junction：服务会拒绝读写，换成普通文件即可。

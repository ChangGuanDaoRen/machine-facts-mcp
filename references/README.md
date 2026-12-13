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

之后随便写：表格、列表、段落都行。

## 复核日期

- 只从**首行**解析，格式必须是真实的 `YYYY-MM-DD`。
- 表示**整节都核对过**，不是「最近追加过一行」。
- 没有日期 → `verifiedStatus: "missing"`、`unverified: true`。
- 日期写错（如 `2026-02-30`）→ `verifiedStatus: "invalid"`。
- 超过 `MACHINE_STALE_DAYS`（默认 30 天）→ `stale: true`。
- 改它只能靠人：`machine_append` 不会动这一行。

## 事实行

`machine_append` 追加的行：

```markdown
- 2026-02-01 [measured] 实测事实（来源：命令与读数）
```

- 日期：追加当天。
- `[kind]`：`measured` / `user_reported` / `documented`。
- 末尾`（来源：…）`必填，`fact` 与 `source` 都不能含换行。
- 老格式（没有`[kind]`）照样能读。

同一节里「同一天 + 同事实 + 同来源 + 同类别」视为重复，工具返回 `already_exists: true` 并不写入。

## 建节

不想手写空文件时，调 `machine_init`（或`npm run doctor`看缺哪些）。
它只会创建不存在的文件，已存在的一律跳过；新建的文件没有复核日期，等你写内容时一起定。

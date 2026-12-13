# references/

真正的数据文件放在这里，一个小节一个文件：`core.md`、`tools.md`……

小节名由 `MACHINE_SECTIONS` 决定（默认 `core,tools,network,pitfalls,accounts,mcp,projects`）。

**这些文件不进版本库**：`.gitignore` 只放行本说明。机器信息该留在自己的仓库或本地，不该跟着工具一起发出去。

## 文件格式

首行写标题与复核日期，工具会读出来：

```markdown
# core — 机型与目录（复核：2026-01-31）

| 项 | 值 |
|---|---|
| 用户目录 | `/home/me` |
| 运行时 | Node 22 / Python 3.13 |
```

之后随便写：表格、列表、段落都行。`machine_append` 会在末尾追加一行

```markdown
- 2026-02-01 某条实测事实（来源：命令与读数）
```

并把首行的「复核：日期」改成当天。

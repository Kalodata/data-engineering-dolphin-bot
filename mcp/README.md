# DolphinScheduler offline MCP

stdio MCP wrapping `Ds32Client` (classic REST). Credentials: `DS_API_*` env or `~/.config/dsctl/offline.env`.

## Feishu bot (SDK)

飞书自然语言 Chat Agent 通过 `@cursor/sdk` **inline `mcpServers`** 挂载本服务（local stdio，**只读**）。  
`agent_mcp_ds: true`（默认）时自动挂载；**永不**对 Chat 设置 `DS_MCP_ALLOW_WRITE`。  
写操作（重跑 / 强制成功）只走宿主确认卡 + 审计日志。

Cloud 读 pipeline SQL 仍走 `cloud_code_on_diagnose` / `cloud_code_on_alert`（与 Chat 分离）。

## Tools (default read-only)

| Tool | Purpose |
|------|---------|
| `ds_status` | Host / project / write flag (no token leak) |
| `ds_list_failed` | Recent FAILURE process instances |
| `ds_list_tasks` | Tasks under a process instance |
| `ds_get_log` | Task log highlights |
| `ds_diagnose` | Classify + playbook for newest/given FAILURE |
| `ds_slow` | Slow SUB_PROCESS / nested jobs |
| `ds_progress` | RUNNING instances + stage dig (optional country) |
| `ds_board` | TikTok daily → country board; other projects → simple board |

Write (IDE only): set `DS_MCP_ALLOW_WRITE=1` to expose `ds_rerun`.  
`START_FAILURE_TASK_PROCESS` = resume failed tasks; `REPEAT_RUNNING` = full instance rerun.

## Metabase（只读查数）

`mcp/metabase-server.mjs`。凭证：`METABASE_URL`（默认 `https://bi.kalowave.com`）和 `METABASE_API_KEY`。  
`agent_mcp_metabase: true`（默认）且 key 存在时，飞书 Chat 与告警探查会和 `ds-offline` 一起挂上。没有写入工具。`mb_query` 只接受单条 `SELECT` / `WITH`。

| Tool | Purpose |
|------|---------|
| `mb_status` | Host + key 是否配置（不打印 key） |
| `mb_list_databases` | 库 id / 名称 / engine |
| `mb_list_tables` | 某个库的 schema.table |
| `mb_search` | 搜 question / 表 |
| `mb_get_card` | 读已有 question 的 SQL，不执行 |
| `mb_execute_card` | 跑已有 question |
| `mb_query` | 单条只读 SQL |

## IDE

```bash
npm run mcp:ds
# ~/.cursor/mcp.json → ds-offline
```

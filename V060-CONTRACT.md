# AI Studio v0.6.0 后端接口契约

沿用本机 HTTP 服务和 JSON 请求。以下读取接口的项目或轮次不存在、或轮次属于其他项目时，返回既有的 404 错误。路径里的两段 ID 都是现有项目与轮次的 UUID。

## GET /api/projects/:id/runs/:runId/evidence

接受可选查询参数 `limit`（1–100，默认 50）和 `offset`（从 0 起）。条目按本轮登记时间倒序。

```json
{
  "projectId": "project UUID",
  "runId": "run UUID",
  "items": [{
    "id": "evidence UUID",
    "code": "#E1",
    "kind": "web_fetch",
    "title": "资料标题",
    "sourceUrl": "https://example.com/",
    "summary": "摘要",
    "excerpt": "原文摘录",
    "discoveredBy": "member UUID",
    "hitCount": 2,
    "createdAt": "2026-12-03T00:00:00.000Z"
  }],
  "stats": { "total": 1, "cacheHits": 2, "estimatedSavedChars": 400 },
  "nextOffset": null
}
```

`kind` 为 `web_search`、`web_fetch`、`file_read`、`native_search`、`finding` 之一。没有来源链接或发现成员时对应值为 `null`。摘要与摘录上限是 600 和 4000 字符。原生引用来自模型输出，可显示为「模型引用」。抓取正文来自平台实际请求。

`#E1` 等编号仅在本轮内唯一。跨轮复用会在当前轮登记一个本轮编号。条目的 `hitCount` 是原资料在项目里的累计命中次数。`stats` 统计当前轮，且不受分页限制。节省字符数按缩短后的摘录估算。增量事件 `EVIDENCE_ADDED` 和 `EVIDENCE_CACHE_HIT` 的 `text` 是 JSON 字符串，有 `id`、`code`、`kind`，可触发重新读取资料页。

## GET /api/projects/:id/runs/:runId/checkpoint

```json
{
  "runId": "run UUID",
  "runState": "STOPPED",
  "phase": "AREAS",
  "savedAt": "2026-12-03T00:00:00.000Z",
  "canResume": true,
  "taskPlan": {
    "summary": "准备对比资料",
    "acceptanceCriteria": ["每项附来源"],
    "assignments": [{
      "memberId": "member UUID",
      "scope": "负责范围",
      "deliverables": ["具体交付项"],
      "avoidOverlapWith": ["避开的重复方向"]
    }]
  },
  "stages": [
    { "key": "plan", "status": "completed" },
    { "key": "decompose", "status": "completed", "areas": [] },
    { "key": "execute", "status": "pending", "areas": [] },
    { "key": "exchange", "status": "pending", "areas": [] },
    { "key": "summary", "status": "pending" },
    { "key": "review", "status": "pending" }
  ]
}
```

状态包括 `pending`、`running`、`completed`、`skipped`。每个 `areas[]` 项含 `memberId`、`status`、`taskPlan` 和 `workers[]`。每个成员项含 `memberId`、`status`、`exchangeStatus`。无结构化计划时 `taskPlan` 为 `null`，且可使用旧版文本计划。无保存记录时 `phase` 和 `savedAt` 为 `null`。此读取接口只判断检查点是否可续跑，不主动刷新供应商额度。实际续跑仍用现有 `POST /api/projects/:id/runs/:runId/resume`，接受有检查点的 `STOPPED` 轮次。

## 项目 snapshot 与任务发起

- `GET /api/projects/:id` 的 `runMeta[runId]` 新增 `toolMode` 和 `modelToolModes`。`toolMode` 汇总已完成模型调用的工具模式。`modelToolModes[memberId]` 为 `{ modelId, provider, toolMode }`，记录该成员最近完成的调用。历史轮次默认 `platform`，模型映射默认空对象。

## 可选成果检查方式

- `POST /api/projects/:id/runs` 可组合设置 `executionMode` 和 `checkMode`。`checkMode` 支持 `project`（默认使用项目的审查员配置）、`self`（同一执行角色在只读步骤中检查）、`independent`（由独立的项目审查成员复核）。选择 `independent` 但未配置审查员时返回 `REVIEWER_REQUIRED`。
- 本轮选择写入检查点。快照的 `runMeta[runId].checkMethod` 说明本轮配置的检查方式：`self`、`independent`、`none`。旧数据可能为 `null`。交付版本的 `checkMethod` 在写入检查结论后显示；`approvalMeta.review.reviewerId` 会标记实际检查角色或 `platform-gate`。
- 自检与独立复核均可按返工次数上限进入返工流程。自检通过仍可保存并导出成果。需要独立复核的工作树合并、交付通知草稿和跨项目交付触发器不满足于仅有自检结论。
- `POST /api/projects/:id/runs` 新增可选 `toolMode`。值为 `platform`、`hybrid_native_search`、`native_full`。省略时，允许公开网页搜索的自定义预设为受支持 CLI 启用只读原生搜索。显式 `platform` 关闭原生工具。`native_full` 还要求本轮 `permissionLevel: "full_access"`。API Key 和 Ollama 继续使用平台工具。分工与独立审查调用继续使用平台路由。
- Codex 的原生命令仅在临时目录沙箱内运行。Antigravity 和 Claude Code 采用各自的搜索或只读工具清单。正式项目写入走平台标签，继续生成真实差异与撤销记录。配置主机白名单时，联网回落到平台以继续执行该白名单。
- `PEER_MESSAGE` 和 `PEER_REPLY` 事件新写入的 `text` 为 JSON 字符串，有 `summary`、`evidenceRefs` 和 `action`。回复另含 `replyTo`。读取时应兼容历史纯文本。任务日志的事件引用使用 `#EV<number>`，资料引用使用 `#E<number>`。
- 现有 `GET /health` 保持原样。`GET /api/health` 缺省版本为 `v0.6.0`。

参数依据见 [Codex 配置参考](https://developers.openai.com/codex/config-reference)、[Antigravity 自定义代理](https://antigravity.google/docs/cli/subagents)、[Antigravity 工具](https://antigravity.google/docs/sdk/tools) 和 [Claude Code CLI 参考](https://code.claude.com/docs/en/cli-reference)。

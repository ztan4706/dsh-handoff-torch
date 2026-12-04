# 变更日志

## 1.0.1 — 2026-12-04

**交接不再把旧会话掐在半句上。** 交接发生在旧会话自己的 turn 里；上一版当场 `stopActivity` 归档，
旧会话正在写的收尾内容被直接撕掉（界面上只剩一句 `tool call aborted`）。

- **归档改成延后**：交接时只记一笔 `state.pendingArchives`，等旧会话 `agent/status` 转 `idle`
  （或下一次 `turn-stopping`）再归档；`settleMs`（默认 1500ms）留出一拍让这一轮收干净。
  兜底：超过 `pendingTtlMs`（默认 10 分钟）还没结束就带 `stopActivity` 强收，事件标 `why: deadline`。
- **新工具 `handoff_wait`**：新会话起来第一件事先等旧会话这一轮说完（并顺手带回交接文档正文）；
  不传 id 就等「把这一棒交给我的那个会话」。它看的是「这一轮结束没有」，不是「文档写好了没有」。
- **接班 prompt 改成先等再读**：第一步 `handoff_wait`，之后才读交接材料；`session_archive` 退化成兜底
  （插件一般已经替旧会话归档了，还在役才补一刀）。
- **`handoff_status` 多一个 `pendingArchives`**：欠着没归档的会话、目标、期限一眼可见。
- 提醒文案同步说清「归档会等你这一轮说完」。

## 1.0.0 — 2026-12-04

**到线交接 + 链路时间线。** 从「到线自动交接」长到「能自己判断何时交接」，中间修过的坑都收进这一版。

- **到线交接**：`agent/turn-stopping` 读 `contextPressure`，按物理窗口算百分比；warn 线提醒收尾，hard 线写文档、起下一棒、继承权限、归档旧会话。
- **`handoff_now`**：不等硬线，模型自己挑一个干净的位置交接；`summary` 写进文档的「这一轮做了什么」，`dryRun` 只写文档。
- **交接链**：`state.sessions[*].handoff.to` 拼出链路，对话区 tab 与设置页都能看；链备注、全归档折叠、点行打开。
- **每条链自己的阈值**：默认 50 / 55（占窗口），界面改、`POST /thresholds` 存；「默认」一键复位。
- **压缩线提示**：同一行标出 DSH 自动压缩线（`min(窗口×0.8, 窗口−256k−64k)`），硬线越过它时红字警告。
- **`chain_relink`**：两个接班撞车后，把指错的「下一棒」改回来（防环、防一棒两个上一棒）。
- **`readHint` / `handoffHint` / `registryPath`**：不同工作区的启动约定、交接写法、会话登记表都走配置，插件不假设任何本地文件。
- **注册闸门**：同名工具已存在且接口兼容时不重复注册（`handoff_status().externalTools` 可查）。
- 纯 ESM、无外部依赖、无网络请求；状态只写 `storages/dsh-torch/` 与配置的交接目录。

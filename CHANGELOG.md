# 变更日志

## 1.15.3 — 2026-12-31

**整合版（房东 12-31 21:1x 裁）：engines.dsh 按新规收窄 ＋ CAPA-016 修法——`handoff_status` 返回值统一洗成宿主认的「无损 JSON」。**

- **engines.dsh 收窄**：按 2026-12-31 房东定「兼容上限跟本机测通的最新宿主走」，改成 `>=0.4.0-rc.1 <=0.4.1-alpha.1`（含 0.4.0-rc.2、0.4.1-alpha.1；旧线 0.2.x / 0.4.0-alpha.1 不再声明）。README 运行环境表同步。
- **CAPA-016 根因**：宿主对工具返回值做严格的 lossless JSON 校验（`snapshotJsonValue`／`walkJsonValue`）——`undefined`、`NaN`／`±Infinity`、`-0`、`Date`／`Map`／`Set`／class 实例、带额外自有属性的数组、循环引用都整笔拒收；`JSON.stringify` 会悄悄丢掉 `undefined`，所以落盘/落 state 看着干净，内存里的返回对象却会让整个调用炸。`handoff_status` 直接交内存对象（`modelGate`、`handoffOps` 等），其中 `modelGateStatus()` 的 `from/to` 若缺字段（`g.prev.provider` 等为 `undefined`）就是那根引信；12-31 17:06 那次失败与交接的 model-pin 窗口重合。
- **修法**：
  - 新增 `lib/json-safe.js`：`toJsonSafe(value)`——对象里 `undefined`／function／symbol 属性丢弃、数组元素转 `null`、非有限数→`null`、`-0`→`0`、`Date`→ISO、bigint→字符串、`Map`→对象、`Set`→数组、class 实例→普通对象、循环引用→`'[Circular]'`；`losslessViolations(value)` 按宿主同一套规则列违规点（测试用）。
  - `handoff_status` 的 `execute` 返回值统一 `toJsonSafe(...)` 后再交出去。
  - `modelGateStatus()`：`from/to` 每个字段 `?? null`，`ownerPid/expiresAt` 非有限数→0，`orphanedAt`/`error` `?? null`。
  - 写 state 的模型闸路径（`acquireModelPin` 的 `prev/next`、`recoverModelGate` 的 `current`）先 `toJsonSafe` 再落，不赋 `undefined`。
- **不变**：工具名、参数、返回结构（字段仍在，缺值变 `null` 而不是消失）；事件、文档、面板接口不动；顺手带上 12-30 问鲸转的 `tests/workspace-compat.test.mjs` 平台门控（Windows 才断言大小写别名，Linux 用原路径）——只改测试夹具，无行为变化。
- **测试**：新增 `tests/json-safe.test.mjs` 5 条（sanitize 规则＋`losslessViolations` 反例）；`tests/smoke.mjs` 新增 1 条（种子 gate 的 `prev` 缺 model／`next` 缺 provider → `handoff_status` 返回值 `losslessViolations` 空、`from/to` 缺字段为 `null`）。全套 **220 条（单测 125＋smoke 95）0 FAIL**；旧码 1.15.2 上该新 smoke 断言 FAIL（1 fail／94 pass，日志 `其他\缓存\torch-1153-red-20261231\smoke-old-code.log`）。
- **声明**：`engines.dsh` 口径＝2026-12-31 房东「上限跟本机测通的最新宿主版本走」；CAPA-016 修法按房东 12-31 21:1x 裁示＋根因备忘录 `项目\会话交接\CAPA-016-根因确认-20261231.md`。旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.15.2\`（28 文件，改前拍）。
- **加载本版需要重启 DSH**；在役仍是 1.15.2，重启后带这个整合版。

## 1.15.2 — 2026-12-30

**P1 热修（issue #6）：硬线撞棒分支不再向会话本人投递硬线提醒，杜绝自喂成投递风暴。**

- **问题**：1.15.1 的 `onTurnStopping` 硬线分支在 `collisionOf(sessionId)` 命中时每次都 `deliver()` 一条硬线提醒——无一次性闸、无冷却。撞棒记录按写者会话存，命中的永远是「这个会话自己写了手工交接目录」。每条提醒以 schedule 投递形式成为新轮次，新轮结束又触发 `turn-stopping`，15 分钟窗口内循环自喂；2026-12-29 16:37:14–16:39:32 UTC 一位过硬线的手工交接会话 2 分 18 秒被灌 67 条（events seq 1–67，deliver-failed 0）。
- **修**：碰撞分支只保留「暂停自动接班」与事件记录，**删除向本人的 `deliver`**；`collision-blocked` 按 `collisionWindowMinutes` 窗口在 `state.sessions[id].collisionBlockedAt` 节流，每窗口最多记一条（事件带 `nudged:false`）。`collisionWindowMinutes` 之外重新允许记事件；显式 `handoff_now`（含 `force:true` 盖过撞棒闸）与文档里的撞棒提示不变。
- **不变**：不改变 `deliver()` 普通路径、warn 一次性闸、`hardGate`、`manualWrites` 判定、`handoff_now` 的撞棒拒绝、交接文档格式；只新增可选 state 字段 `collisionBlockedAt`（旧 state 不用迁移）。
- **测试**：`tests/smoke.mjs` 新增 issue #6 回归（过硬线＋手工目录 write＋连续 30 次 `agent/turn-stopping` → 0 条 `dsh-torch 投递`、0 个 `new_once`、1 条 `collision-blocked` 事件、state 留节流时间）；旧版 1.15.1 上该断言应为 FAIL（每条 turn-stopping 都投一条）。全套 **214 条（单测 120＋smoke 94）0 FAIL**；新版回归在 1.15.1 旧码上实跑 FAIL（30 条投递 != 0）。
- **声明**：`engines.dsh` 保留 2026-12-30 `dsh-engine-sync` 自动补的 `|| 0.4.1-alpha.1`（随本版正式收编）；旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.15.1\`（28 文件，改前拍）。
- **加载本版需要重启 DSH**；在役仍是 1.15.1，重启后才带这个热修。

## 1.15.1 — 2026-12-29

**P1 热修：cwd 是文件系统根 `/` 的会话不再被判 `unknown-cwd`，可以交接。**

- **问题**：`lib/rooms.js` · `bucketFor()` 把 `"/"`（以及 `"//"`、`"\\"`）去尾斜杠归一成空串，配了 `roomRoot` 时落入 `unknownCwd:true`；`runHandoff` 在 room 阶段 fail-closed（`handoff-failed where:"room" code:"unknown-cwd"`）——cwd 为 `/` 的会话（NAS 收件箱就是）永远交不了接。
- **修**：先 trim + 反斜杠转正斜杠；纯斜杠保留为 `"/"`；空串／空白仍为 `""`。根目录的兜底目录是 `/.dsh/handoff`（不再拼出 `//`）。
- **不变**：命中 `workspaceRules`（如 `{ match: '/' }`）仍走 owner；无规则时 `/` 仍是 stranger（不拿房主四件套）；`unknownCwd` 仍只对真的读不到 cwd 生效；状态格式、配置项、其它接口零改动。
- **测试**：`tests/rooms.test.mjs` 新增 1 条（根 cwd 不算 unknownCwd、stranger 兜底 `/.dsh/handoff`、`match:'/'` 规则仍 owner、空白仍 unknown）；全套 **213 条（单测 120＋smoke 93）全绿**；新测试在 1.15.0 旧码上 FAIL。旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.15.0\`（28 文件）。
- **加载本版需要重启 DSH**；在役仍是 1.15.0，重启后带这个热修。

## 1.15.0 — 2026-12-29

**Issue #5：常规接班不再点名 `handoff_chains`；它按会话收窄，传 sessionId 默认只回当前那条链。**

- **问题**：每次接班 prompt 都写「`handoff_chains` 能看清自己在哪条链」，工具描述也写 "Call it before taking over…"，新会话据此调用；而工具即使传了 `sessionId` 也把本机全部链带回来。2026-12-29 实测一次回包 126,644 B／3,243 行（19 条链、147 个节点），当前链只占 23.6 KB，其余 18 条链 72.2 KB（约 57%）与本棒无关也进了上下文。
- **接班 prompt 去掉点名**：`只接这一条链；别的链上的会话不该动（handoff_chains 能看清自己在哪条链）。` → `只接这一条链；别的链上的会话不该动。`；前面「链路：「名」第 N 棒（这一棒之后是第 N+1）」不动。自动交接与 `handoff_now` 共用这段 prompt，两路同时生效。
- **工具描述改为按需**：`handoff_chains` 去掉 "Call it before taking over…"，写明撞棒／`chain_relink` 前这类场合才用；`sessionId` 默认只回当前链、`all:true` 才全量。
- **输出按会话收窄**（只改工具 `execute`，不动 `chainsNow()` 与面板 `/api/dsh-torch/chains`）：`handoff_chains({sessionId})` 命中时 `chains` 只含 `current.chainId` 那一条（数组长度 1，形状不变）；新增可选布尔参数 `all`，`all:true` 回全部链＋`current`；不传参仍是全部链（向后兼容）；找不到该会话时 `current:null`、`chains:[]`，不把别人的链倒出来；新增顶层字段 `chainCount`＝全机链总数。
- **不改**：`state.json` 数据结构、交接文档格式、配置项、面板接口。
- **测试**：新增 1 条单测（接班 prompt 不含 `handoff_chains`，链路名与第几棒仍在）＋4 条 smoke（传 id 只回当前链／传 id＋`all:true` 全量／不传参兼容／未知 id 空链），全套 **212 条（单测 119＋smoke 93）全绿**；新测试在 1.14.0 旧码上运行全部 FAIL（单测 1/1、smoke 4/4），修后全过。**旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.14.0\`（28 文件，改前拍）。**
- **加载本版需要重启 DSH**；在役仍是 1.14.0，重启后才带这个改动。

## 1.14.0 — 2026-12-28

**Issue #4：deadline 不再静默强杀在途 subagent；交接文档与事件把在途状态说清楚。**

- **问题**：旧会话到硬线交接后，若派出的 subagent 仍在跑，普通归档会被宿主拒绝（`the session is active (subagent)`）；`pendingTtlMs` 到期后 `deadline` 原先直接调用 `archiveSessionVia(id, true)`，把在途 subagent 一并停掉。它未落盘的工作丢失，完成回报也无处可送，交接文档和事件日志都不提这件事。
- **deadline 先查再动**：提前用宿主只读 `subagents.listDescendants(sessionId)`（1.5 秒超时，查不到就降级）列 `kind=child` 且 `activity=running` 的后代。只要还有在途 subagent，就不调用强归档，不发 `archived`；待归档保留，写 `archive-deferred` 事件（`blockedBy:'subagent'`、数量、名单），把这一笔的 `deadline` 顺延一个 `pendingTtlMs`（期间走普通非强制归档，subagent 结束后自然归档；下次到期仍有人在途就再顺延）。
- **旧宿主/竞态双保险**：即使列不出来，deadline 也先试 `stopActivity:false`；拒绝里是 subagent（结构化 activity，或旧宿主明确的 `active (subagent)` 文案）同样转 `archive-deferred`，绝不升级成 `stopActivity:true`。只有不是 subagent 的卡死仍在 deadline 才走原来的强收；`schedule-only-idle` 的受控升级保持原样。
- **交接文档提前提示**：交接时若查到在途 subagent，文档在「上一轮最后一段输出」之前加警告章节，列出名称／id／层级，并写明旧会话会等它们结束后再归档、完成回报只回旧会话、接班者要结果得去旧会话记录取，别重复开工。deadline 才查到的（原文档没写）会在文末追加同主题提示，带唯一 marker，不重复追加。
- **状态可见**：`handoff_status.pendingArchives[id]` 多 `blockedBy:'subagent'`／`subagentCount`／`subagents`／`archiveDeferredAt`；`archive-failed` 遇 subagent 拒因也带 `blockedBy:'subagent'`。不改变工具名、参数或返回结构。
- **测试**：新增 3 条单测（`host-contract` 的 subagent 拒因识别、`decide` 的文档警告）与 3 条 smoke（交接文档提示、无 subagents 服务时照常交接、deadline 不强杀／拒因不强归档／结束后正常归档）。**208 条（单测 118＋smoke 90）全绿**；两条新的 issue #4 行为 smoke 先在 1.13.0 旧代码上运行并 FAIL（`no archive call at all`／缺文档警告），修后全过。
- **声明**：`engines.dsh` 保留 `|| 0.4.0-rc.1`（2026-12-27 `dsh-engine-sync` 的声明补齐，随本版正式收编）；实际验证宿主 0.4.0-rc.1，Node v24.22.3。旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.13.0\`。
- **加载本版需要重启 DSH**；在役仍是 1.13.0，重启后才会带这个修复。

## 1.13.0 — 2026-12-24

**DSH 0.4.0-alpha.1 兼容：接班会话改用 workspaceId 归属，rc.4 的 cwd 路径保留。**

- 新增 `lib/workspace-compat.js`：旧宿主（无 v3 `environments.mainDirectory` 能力）原样返回 `{cwd}`；v3 宿主先用 `workspaceRegistry.resolveBySession(sessionId)` 取源会话所属工作区，取不到才按默认环境主目录做唯一目录匹配。能确认源会话无工作区时仍可 `{cwd}`；同一目录命中多个工作区且没有成员关系时明确报错，不默认选第一个。
- `index.js` 的 `new_once.create` 改由该 helper 生成：alpha 上传 `workspaceId`，不再与 `cwd` 混传；`agentPreset`、权限继承、模型闸、交接文档、归档和链状态的其余逻辑不动。
- 新增 7 条单测（115 条单测全绿）和 2 条 alpha 形状 smoke（87 条 smoke 全绿；全套 202 条 0 FAIL）。旧 rc.4 的 `create.cwd=/workspace/demo` 断言保留。
- `engines.dsh` 扩为 `>=0.2.2-rc.1 <0.3.0 || 0.4.0-alpha.1`；README 同步。旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.12.1\`。
- **加载本版需要重启 DSH**；旧 1.12.1 在 alpha 上已被停用，避免不兼容的继承逻辑启动。

## 1.12.1 — 2026-12-19

**P1 hotfix（发布后自查发现）：长路径没有 `#L` 时 `lib/links.js` 的回溯爆炸会让 `handoff_now` 卡死。**

- 根因（自原实现 1.0 起就在）：`ANCHOR_HASH_RE`／`ANCHOR_COLON_RE` 把 `[^...]+` 嵌进 `(...)+`，遇到多段 Windows 路径后面没有 `#L`／`:nn` 时指数级回溯。真转录实测：733 条消息（2.2 MB）上 `extractLinks` 超过 90 秒不返回——`handoff_now` 在 11:44 那次调用里就是卡在这里（未落文档、未起下一棒；主屋随后重启）。单条 4 KB 的 handoff_wait 结果就能卡在 `ANCHOR_HASH_RE`。
- 修：路径段 `SEG` 排除 `\`、`/`、`:`、`#`，每段只有一种切法 → 确定性匹配。新增回归测试（40 段长路径、无 `#L`，<1s）。修后同一 733 条：`extractLinks` ≈ **288 ms**（原来 >90s），`countToolCalls` 8 ms。全套 **193 条（单测 108＋smoke 85）0 FAIL**。
- 不动接口／返回结构；纯内部修复 → 版本 z 位（1.12.0→1.12.1）。旧版快照 `其他\备份\插件版本\dsh-handoff-torch-1.12.0\`（26 文件）。

## 1.12.0 — 2026-12-19

**链接留存 + 工具使用统计：接班者别再重搜本轮找过的东西，「这条链最常用哪些工具」开始有数据。**

- 背景（房东 2026-12-19）：交接文档只搬「上一轮最后一段输出」，会话中间搜到的 URL、读过的文件一概不带，接班者只能重新搜一遍，白花 token；专项链的工具去留也没有依据。两份材料其实都在 `agent.session.deriveMessages()` 里——交接那一刻脚本直接采，**源会话零额外 token**。
- **新增 `lib/links.js`（纯逻辑，可单测）**：`extractLinks(messages)` 从消息历史抽 URL + 本地文件路径——`read` 类工具参数带 `offset/limit` 时出 `#L24-L50` 行锚点，正文里的 `路径#L24` / `路径.ext:34` 也认（含带分隔符的相对路径）；去尾随标点、去重，超过 `max`（默认 20）时**保留最近出现的**（重复出现会挪到末尾）；text 块超 32768 字符跳过（文件正文倾倒不是链接查找）。`countToolCalls(messages)` 按工具名计数，`skill` 调用细化到 `skill/<技能名>`；块形状不认识时退到按 tool/result 消息的 `toolName` 数，不整段归零。不赌具体字段名：通用扫描 + 尽力取字段，形状漂移只会少采不会炸。
- **交接文档新「附」章节**：「本轮链接清单」（自动采集，`handoff_now` 的 `links` 参数标注的加 ★；标注了但没采到的也单列；每条只写 `值#锚点`，不再带来源标注）。没采到链接也写明，别让接班者猜。**工具使用统计不进交接文档**（连一行摘要都不留，数据在 `state.chainToolUsage` / `handoff_status`）。
- **接班 prompt** 新增一条：链接/文件用文档清单里的（★ 优先），同一目标别重搜；清单外的才允许重新搜。
- **`handoff_now` 新增 `links` 参数**（数组）；提醒线文案引导模型把真正用过的链接写进来——自动抽取保「找到过什么」，模型标注保「哪些有用」。
- **`handoff_now` 新增 `lastOutput` 参数**（可选字符串）：提醒之后又做了实质工作时，显式指定交给下一棒的「最后一段输出」。
- **链级累计**：`state.chainToolUsage[链根] = { tools, rounds, lastAt }`，每次交接累加；头一棒还没有链边时按会话 id 记（它就是将来的链根）；`dryRun` 演练不累计。`pruneState` 随链裁剪；`handoff_status` 输出 `chainToolUsage` 可查。
- **配置**：`collectLinks`（默认 true）、`linksMax`（默认 20）、`toolUsage`（默认 true）。
- **当天审核修正（主屋阿饱审问鲸的原实现，问鲸复审；同日并入 1.12.0，未单独发版）**：
  - **issue #3（「上一轮最后一段输出」抓成提醒后的收尾话）**：投提醒之前把当时的最后一条 assistant 文本快照进 `state.sessions[id].preNudgeOutput`；交接时若当前最新 assistant 文本已不是那份快照（＝「我先收尾…」这类仪式语），改用快照。提醒之后确实又做了实质工作 → `handoff_now({ lastOutput })` 显式覆盖。
  - **真实 `deriveMessages()` 形状**：tool-call 块是 `{type:'tool-call', name, arguments:'JSON 字符串'}`，旧码只吃对象 → read 的行锚点与 `skill/<name>` 在生产里从未生效（smoke 假数据用 `input:{}` 所以假绿）。现 `parseArgs` 两种都吃。
  - **路径噪声**：先遮 URL 再跑路径正则（不再出 `p://127.0.0.1#L8086` 这类假文件）；JSON 转义的双反斜杠路径归一（`H:\\鲸屋\\…` 与 `H:\鲸屋\…` 去重）；text 块大正文受 `maxBlockChars` 约束。
  - **token 精简**：链接行去掉来源标注；工具统计整张表退出交接文档（旧样本里占 616/3536 字），文档里连一行摘要都不留，完整数据仍在 state。旧样本文档里链接清单 + 工具表合计 2,141/3,536 字（60%）。
  - **测试**：188 → **192 条（单测 107 + smoke 85），0 FAIL**；新增 4 条红例（3 条 links 单测 + 1 条 smoke）先在旧码上 FAIL，修后全绿。**装上新版需要重启 DSH。**

## 1.11.0 — 2026-12-16

**rc.2 契约耦合修复：交接确认误报（CAPA-009／issue #1）与空闲 schedule-only 自动归档被拒（CAPA-010／issue #2）。**

- 版本说明：范围仍为定稿 CHG-TORCH-2606。首次内部候选 `1.10.0` 打包后独立复审发现归档在途并发并加固，重打被 `version-bump` 闸拦（未拿 force 绕）；按本屋 V 规则运行时内容调整升 y，未发布的候选改为 **1.11.0**，验收口径不变。

- **确认通道（CAPA-009／#1）**：rc.2 的 `schedule.run` 成功分支返回 `ScheduleCatalogEntry`（任务条目，**无 `code`**），1.9.0 只认 `code:'ok'`/pending 导致四例 `handoff-unknown` 假失败。新增 `lib/host-contract.js` 按真实返回形状分类：同任务条目、已知状态与目标才 admitted；旧 `code:'ok'` 兼容，pending 照旧等待，throw／not-found／未知 code／未知 status／空壳仍 fail-closed。真实成功有限等待后继并 finalize，不再写 `handoff-stuck`/`handoff-now-failed`。
- **并发收尾与旧账**：`finalizingOps` 改单飞共享结果，`handoff_now` 与对账同时收尾时等待同一 Promise，不再被 `finalize:in-flight` 打回假失败；归档侧 `archivePending` 也加在途单飞，idle／sweep 重复触发不会重复发受控 true 或写两条 archived；进入 handed/archived 时清 `lastError`，启动/周期对账清掉终态旧账上的伪 `lastError`（保留 archivedAt/历史）。
- **空闲 schedule-only 受控归档（CAPA-010／#2）**：rc.2 把指向旧会话的所有 active schedule（包括 2200 年 peer 占位）都列为活动。第一次仍 `stopActivity:false`；只在结构化 `workspace/session-active` 明确仅 `schedule` 活动且旧会话已闲时，才允许同一 attempt 内一次 `stopActivity:true`，让 rc.2 写归档并自行清理阻塞任务。activity 混有 turn/subagent/job、running、普通错误或旧宿主无结构错误一律不升级、不猜文案，保留 H-07 的退避保护；deadline／人工强归档不变。成功后 archived 事件带 `escalated:'schedule-only-idle'`。
- **不动的边界**：`retargetSchedules` 继续跳过 >365 天惰性 at 任务，不直接 edit 删除，不碰 CAPA-008 的通知风暴修复；`deliver()` 的普通投递路径保持原样（其异常 status 无 code 时不记事件，交一档审核另判）。H-10、`engines.dsh` 声明均未夹带。
- **测试**：单测 83→89（新增 `tests/host-contract.test.mjs` 6 条）；smoke 74→83（新增 rc.2 真实条目、未知形状、并发 finalize、旧 lastError 清理、schedule-only 空闲升级、混合族不升级、拒绝途中转 running 不升级、升级再失败与下次重走、归档在途单飞）。两条红例先在 1.9.0 仓库外副本上失败，修复后转绿。全套 **172 条，0 FAIL**。**装上新版需要重启 DSH。**

## 1.9.0 — 2026-12-15

**CHG-TORCH-2605：按质检报告做一轮硬化——修 13 项 P1＋L-05＋真机焦点延迟 F-01；H-10 仍记 P1、延后另单。**

- **状态与原子写（H-01）**：新增 `lib/state.js`。所有 state 写走锁内「重读盘→新鲜 draft 修改→rev+1→随机临时文件 wx/fsync/rename/回读校验」；租约锁校验 token，可回收死锁/过期锁，旧 holder 迟到不能覆盖或解锁。写失败 strict 明确报错；自动路径保留内存 dirty 队列重试，`handoff_status.stateHealth` 可见。只协调共用同库且守协议的 torch 实例，不护宿主文件/旧版进程。
- **硬线与兼容（H-02/H-09/H-11/L-05）**：`autoStart:false`/`dryRun` 的硬线一次性提醒闸独立于 `handedAt`（回落或改阈值才重来）；peer 原值落 `coupling.peer`，原 off 不认领、原缺字段还原为删键、不猜 auto；窗口/阈值改按会话校准，投影 v2 带 sessionId；判级吃未舍入比例（274999/500000 仍 warn，275000 才 hard）。
- **交接工作流（H-03～H-08）**：文档一次验证写全，失败 fail-closed 零副作用；后继只认宿主显式 id；`handoffOps` WAL 先写派发意图，`schedule.run` 至多一次，pending/抛错/无 id 进 unknown 卡住可见、不自动重试、force 不能越过；确认后对账补账；改指失败不归档、只补失败项；普通归档失败只退避且始终 `stopActivity:false`，不误强停。
- **模型闸（H-12）**：`model-pin.json` 独立 WAL＋租约锁；先落原值/目标，再改全局默认，确认接班即还原并回读；还原失败 retry/restore-pending；启动/30s 恢复只接管过期锁，第三方当前值不覆盖。仍只缓解：崩溃到下次恢复间新会话可能继承钉值；根治要宿主支持创建时指定模型。
- **路径与测试（L-01/L-02）**：配 roomRoot 时空/未知 cwd fail-closed，不写房主或 STORE_DIR 兜底；CAPA-006 事件断言改为逐行解析、恰好一条且 level/basis/docPath 全核，五种坏输入自校验必红。
- **焦点延迟（F-01，代码级）**：`/focus` 返回单调 `seq/cursor`；客户端单飞轮询、只认 seq，dock 卸载立即探测并短退避，隐藏期事件不补跳，openSession 异常接住。新增仅验收的内存 `/focus-trace`（ring ≤100、不落盘、非常态接口）。**真机 ≤1.5s 需下一次自然换棒 trace 复测；本次未宣称真机通过。**
- **没有修**：H-10（报告定级 P1，跨插件所有权＋DSH 未启时恢复）延后另单；其余 P2/P3 未夹带。测试：单测 43→83（含 state 14、focus 24）、smoke 61→74；全套 157 条 0 FAIL。**装上新版需要重启 DSH。**

## 1.8.0 — 2026-12-14

**两件事：交接别再给新会话灌一串 `[SCHEDULE CHANGE]`；归档后把对话焦点递给接班人。**

1. 房东 12-13 晚截图：一次交接出现 **8 条「上下文注入 · schedule」**（7 条 `updated` + 1 条 `deleted`）。
   peer 每次重启新建收件箱占位任务（2200 年不响）攒到 7 个，torch 交接时逐个改指，每个 edit 都触发
   DSH 给「涉及会话」投一条变更通知。CAPA-008（P2，复发）／变更单 CHG-PEER-TORCH-2603。
2. 房东 12-14 早：归档旧会话时，看着旧会话的客户端退回「默认页面」，要人自己点新会话。变更单 CHG-TORCH-2604。

- **改指跳过惰性任务**（CAPA-008）：`kind='at'` 且 `scheduledAt` 距今 **> 365 天** 的一次性任务不再搬——
  它们不会响；`rrule` 与一年以内的照搬（周期任务真的会悬空）。
- **新只读接口 `GET /api/dsh-torch/focus`**：返回最近带 `to` 的 `archived` 事件（内存事件里取 10 条）。
- **客户端跟焦点**：`conversation.composer.dock` 注册补 `inject(sessionId)` 记「当前对话」，卸载后
  **4 秒宽限**（归档瞬间先卸挂）；每 **1.2 秒** 拉 `/focus`，只在新事件 `from === 当前对话`、人在对话页、
  60 秒内才 `openSession(to)`。焦点不在旧会话、人在面板页、标签页在后台——一律不跳。
- 测试 59 → 61：改指只动会响的任务；`/focus` 无事件返回空表。
- 没有新增持久状态；失败一律静默（接口 404 / `openSession` 抛错都不影响交接本体）。

## 1.7.1 — 2026-12-13

**只有测试，运行时一行未改。**

1.7.0 的审查包打早了一步：`ship_pack` 跑在 14:47:46，而补「事件 level 断言」的提交 `c744e58` 在 14:48:29——
src 包里的 `tests/smoke.mjs` 比 HEAD 旧，`version-bump` 闸把重打包拦下了（「内容变了，版本还是 1.7.0」）。
闸是对的，所以不绕它：按 z 位升一版（不动实际行为），重打包后再送审销项。**1.7.0 从未发布。**

- 新增：smoke 里断言手动 `handoff_now` 的交接事件必须记 `"level":"unknown"`（不许兜底成 hard）。
- 运行时、依赖、导出面、engines 均无改动。

## 1.7.0 — 2026-12-13

**CAPA-006：把「profile 重载」当成了「卸载」；喊话也不说自己按什么算的。**

装机后主屋与 NAS 各出现一次 `/hello` 报 `handoff.mode = auto`、磁盘却是 `off`——
torch 的 cleanup 在重载时也跑，把 peer 的 handoff 放回了 auto；而 peer 内存里停在启动那一刻。

- **还原判据换成实例 id**：本实例启动时写 `state.coupling.instanceId`；cleanup 不再当场还原，
  而是记一笔 `pendingRestore`，过 `restoreGraceMs`（默认 **5000ms**，NAS 实测最坏间隔 2.6s）再看
  state 里的实例还是不是自己。有新实例＝重载，不还原；还是自己＝真卸载，还原。
- **启动即认领**：新实例起来先清掉遗留的 `pendingRestore` 并留 `reload-claimed` 事件——
  常见竞态在这一步就关了，宽限期只兜底。
- **两类事件留痕**：`reload-claimed`（谁认领、从谁手里）/ `peer-uncoupled`（还成了什么、为什么）。
- **接班 prompt 说清来源**：`到硬线了（51.2%，窗口 1049k，硬线 55%）`／`到动笔线了（…）`／
  `该换棒了（这一轮没读到阈值与百分比）`／手动交接写「不是到线触发的」——**不知道就说不知道**。
- **事件不再拿 hard 兜底**：`level` 取真实值，读不到写 `unknown`（问鲸复核点出来的「假装」残留）。
- **交接文档「原因」带口径**：`到硬线 51.2%（窗口 1049k，硬线 55%）`。
- `restoreGraceMs` 可配（测试里调到 60ms）。
- 测试：单测 43（新增 `couple.test.mjs` 7 条＋prompt 三案），smoke 59（新增「重载不还原」；
  「卸载还原」改成走宽限期）。

## 1.6.2 — 2026-12-11

**问鲸 1.6.1 复核的两条 P2 收口。**

这是 1.5.7 之后的一次发布，同时带上两个未单独发布的本地版本：1.6.0（接班落名不再算「改名」、
链路卡按链自己的窗口算）、1.6.1（交接模型继承源会话）、1.6.2（本段 P2 收口）。

1. **注释版本号**：四处 `1.6.2` 改成 `1.6.0`（接班落名、链路卡窗口这两条功能随 1.6.0 发布，
   CHANGELOG 也是 1.6.0 段；写 1.6.2 会让以后翻代码对不上账）。
2. **模型闸串行化**：`钉全局默认 → 起棒 → 还原` 整段进一个进程内 Promise 链。两条链在同几秒过线时，
   后来者等前一条还原完再钉，不再互相覆盖；起棒失败也不会卡住后面的队列。
3. **还原改 CAS**：还原前重读 `currentSelection()`，只有默认仍是本棒钉进去的值才还原；
   起棒窗口里有人手动切了默认，就保留他的值并记 `model-restore-skip`（不再把用户的选择盖回去）。
4. 冒烟 57 → 58：新增「起棒期间默认被改过就不覆盖」一条。

（只改 `index.js` / `client.js` 注释 / 测试；接口与协议没动。）

## 1.6.1 — 2026-12-11

**交接模型改成「继承源会话」**（同一批未发布的改动，随 1.6.0 一起审）。

以前模型只能固定钉：`model` / `modelProvider` 是全机器配置，一条链钉了 qwen4，另一条 deepseek-flash
的链交接时也会被换成 qwen4；昨天问鲸那条链就是这么把主屋的默认钉成她的思考模型的。

- 没填 `model` 时，起棒前读**源会话此刻的模型**（`agent.model.current()`：待切换的 pending →
  最近一次请求 → 建会话时的 options；读不到再退回 `session.requestHeader()`），把它设为全局默认、
  起棒、然后还原。每条链照自己的模型接班。
- 源会话模型和当前全局默认**相同**时不写配置（记 `model-skip`），少一次 profile 写入。
- 固定钉仍然优先（`model` / `modelProvider` / `reasoningEffort` 填了就照钉的起）；
  `inheritModel: false` 退回旧行为（不钉，跟当时的全局默认）。
- 冒烟 54 → 57：新增「继承源会话」「相同就跳过」「固定钉优先」三条。
- README 配置表与「第一次运行」同步。

## 1.6.0 — 2026-12-11

**修两个房东报的问题：交接自带的那次改名不该进链路；链路卡的百分比要按链自己的窗口算。**

1. **接班落名不再算「改名」**。以前每一棒接过来都会把名字补成源会话的标题，于是每条链上都留一条「曾用名」记录，看起来像用户改名。
   现在 torch 起棒时把新会话记进 `state.spawned`（`{ at, t, renamed }`）；它接手后 30 分钟内的**第一次**改名视为交接自带：
   只更新当前名、不记 `previous`，也不写 `tool-rename` 事件。之后再改名（用户自己改）照常记录。记满 3 天的条目自动清掉。
2. **百分比按链自己的窗口算**。`/chains` 早就按链算了 `compact`（分母 = 那条链的物理窗口），但面板把**当前会话**的窗口传给了
   每一张链路卡：在 1M 的会话里看 512k 那条链，「50%」会被算成 52 万而不是 26 万。现在卡片优先用 `chain.compact.window`，
   并在标题行标出「窗口 512k / 1M」，分母是哪来的看得见。
3. 冒烟 52 → 54：新增「接班落名不算改名」「链路卡带自己的窗口」两条。

（只改 `index.js` / `client.js` / 测试；接口与协议没动。）

## 1.5.7 — 2026-12-07

**第二轮独立审计的修复。** 这一轮先修「默认配置下交接链走不通」这条 P0，再补 P1/P2。

- **P0：`autoStart:false` 不再闸住 `handoff_now`。** 1.5.0 把 `autoStart` 默认设成 false 时，
  顺手把它当成「整个交接开关」用了——默认安装下模型按提醒调 `handoff_now` 也只得到 `ok:false`。
  现在 `autoStart` 只闸「硬线自动起棒」，显式工具调用一律真交接（仍受 `dryRun` 管）。
- **P0：只提醒的硬线不再标 `handedAt`**，改记 `nudgedAt`；否则这个会话以后硬线直接 return、
  `handoff_now` 也被「已经交接过」挡住，只能一路跑到压缩线。提醒文案也改成「自动接班已关，要接班请开 autoStart 或调 handoff_now」。
- **P0：工具描述里的 70% / 65% 改成 50% / 55%**（1.5.0 只清了头注释，漏了模型看得到的 description）。
- **P0：接班 id 读 `schedule.run` 的 `target.sessionId`**（create 时预留的那个），不是顶层字段；
  1.5.4 写的 `runResult.sessionId` 是死代码，实际还在靠列表差集猜。
- **P0：子代理 / 侧会话默认不交接**（`handoffSubagents: false`）：给 delegated child 起接班再归档，
  等于把委派掐在半路。
- **P1：`state.json` 写前拿锁**：desktop / web / headless 共用 DSH_HOME 时，两个进程整份覆盖会互相抹掉链路史；
  拿不到锁就跳过这次落盘（锁 15 秒当残留）。
- **P1：`runHandoff` 抛错也撤 `handedAt`**（硬线和 `handoff_now` 两个调用点都兜住）。
- **P1：`safeDocPath` 的 `.dsh/handoff` 兜底加内容校验**：头 400 字节得是「接力交接 / 交接文档」格式，
  被改过的 state 不能再借它读任意 `.md`。
- **P2**：`preset` 写错直接 400（对 `agentPresets.list()`）；500 回通用文案；客户端 404 安静显示
  「插件未启用」；`maxChains` 顺带清孤儿 `chainSettings` 并在日志里列被删 id；README 的撞棒说明改成「暂停起棒」。
- 冒烟 49 → 52（新增：显式 `handoff_now` 不受 autoStart 影响、只提醒不标已交接、
  `target.sessionId` 认领、子代理跳过）。

## 1.5.6 — 2026-12-07

**补完审计里剩下的三项：撞棒闸、state 增长、任务分页。**

- **撞棒闸只认「写进目录」**：只匹配 `write` / `edit` / `apply_patch` 的**目标路径**参数；
  `bash: ls 交接目录` 这种读操作不再被误记。硬线自动交接命中撞棒时**暂停起棒**并投提醒，
  不再「照起、只在文档里写一句」。
- **`maxChains`（默认 200）**：启动时把最近 200 条链之外的**已归档**链从 `state.sessions` 移除；
  在役链、未归档会话、交接目标、欠归档的会话一律保留。`titles` 跟着清。
- **任务改指分页**：`schedule.list` 每页 200，最多 10 页；以前只看第一页，
  多出来的任务留在已归档会话上投不出去。
- **归档名单缓存改按文件 mtime**：以前 1.5 秒窗口会读到旧名单（启动剪枝读过一次就更明显）。
- 冒烟 47 → 49（新增：硬线撞棒暂停 / 只读命令不算；`maxChains` 裁剪）。

## 1.5.5 — 2026-12-07

**`state.json` / `notes.json` 损坏不再静默清零。**

- 解析失败先把原文件改名成 `<file>.corrupt-<时间戳>` 并 `warn`，再按空白状态启动；
  以前下一次 `persist()` 会把损坏的原文件整份盖掉，链路史、`titles`、`pendingArchives` 一起没。
- 冒烟 46 → 47（新增：坏 state 留档后继续启动）。

## 1.5.4 — 2026-12-07

**独立审计后的高危修复。** 这一轮只修「会让人赔钱 / 让机器没人交接」的路径。

- **`enabled:false` 现在等于「整个插件不在」**：不注册工具、不挂 `/api/dsh-torch`、不碰 dsh-peer。
  以前只在 turn-stopping 里判一下，关掉 torch 反而把 peer 的交接也关了，机器上没人接棒。
- **`dryRun` 只能加严**：profile 写 `dryRun: true` 时，模型不带参数调 `handoff_now` 也不会真起会话。
- **硬线起棒失败不再留「已交接」**：`schedule.create` 抛错时撤销 `handedAt`、记 `handoff-failed`、
  投一条提醒，下一轮还能重试；以前这个会话会被永久跳过、一路跑到压缩线。
- **写 dsh-peer 的 settings 变安全**：解析失败就不改（以前当空对象覆盖，会把 peers 列表和 token 抹掉）；
  记住改之前的值，卸载时还原原值而不是一律写 `auto`；期间被人改过就不抢。
- **`webServer` 不再是硬依赖**：headless profile 也能交接，面板挂不上只丢面板。
- **`handoff_wait` 的 `docPath` 白名单**：只读 `storages/dsh-torch/handoffs`、配置的 `handoffDir`、
  或 `<cwd>/.dsh/handoff/` 下的 `.md`；不认识的 `sessionId` 直接报错，不再空转到超时。
- **交接文档按 0600 写**（里面有上一轮原文，可能夹着密钥）；`events.jsonl` 的轮转改成每次写入都查大小。
- **起棒认领**优先用 `schedule.run` 返回的 `sessionId`，拿不到才退回「列表差集」。
- `handoff_status` 注册闸门加最小契约，同名不同语义的工具不会再被悄悄判成兼容。
- `deliver` 遇到非 `ok` 的结果记 `deliver-failed` 事件，不再当成功。
- 冒烟 43 → 46（新增：`enabled:false` 不注册、`dryRun` 不可放松、硬线失败撤销 `handedAt`）。

## 1.5.3 — 2026-12-07

**文档收尾：给第三方两条最短路径。**

- README 顶部加 **Install (English)**：Releases 的 tgz、命令行装法、重启、四步自检、默认只提醒。
- 新增 **「安全与数据」** 一节：不联网、同源接口、原子写 + 0600、面板输入校验、
  交接文档含对话内容该怎么对待。

## 1.5.2 — 2026-12-07

**数据生命周期：别让插件用半年后目录变成垃圾场。**

- **`events.jsonl` 轮转**：超过 2MB 时只保留最近 `eventsMaxLines`（默认 2000）行，原子重写。
- **`handoffRetentionDays`**（默认 0 = 不清）：>0 时，启动清理**默认** `storages/dsh-torch/handoffs`
  里超过 N 天的 `.md`；用户自己配的 `handoffDir` 一律不碰。
- **面板显示「自动接班已开」**：`GET /chains` 回包多一个 `autoStart`，开着时顶部有角标
  （hover 说明会新建会话、会花钱），避免第三方忘了自己开过。
- README 的配置块补上这两个新字段。
- 冒烟 42 → 43（新增：旧交接文档按保留天数清理，新文档不动）。

## 1.5.1 — 2026-12-07

**安全加固：面板接口的外部输入、写盘方式、文件权限。**

- **`chainId` 先过 `safeKey`**：只收 `[A-Za-z0-9_-]`、≤64 字符，`__proto__` / `constructor` /
  `prototype` 和带 `/` `..` 的键直接 400。以前这些键会被当成 `state.chainSettings` / `notes.json`
  的对象键写进去。
- **原子写**：`state.json` / `notes.json` / peer 的 `settings.json` 改成「写临时文件 → rename」，
  进程被杀不会留下半个 JSON；写入权限 `0600`（状态里有会话标题、链路和阈值）。
- **`events.jsonl` 按 0600 追加**；peer 的 settings 里有 token，同样 0600。
- **备注上限**：`notes.json` 只保留最近 500 条（按 `updatedAt`），备注文本先剥控制字符再截 200 字。
- 冒烟仍是 41 条，新增两组断言：`__proto__` / 路径字符的 `chainId` 必须 400。

## 1.5.0 — 2026-12-07

**第三方安装者视角的第一轮。** 重点是「装得上、看得懂、不会被默认值吓到」。

- **`autoStart` 默认改成 `false`**：装完不改配置时，到硬线只写文档 + 提醒，不会自动新建会话、不会花钱。
  要用自动接班必须在 profile 里显式写 `autoStart: true`（本机 profile 已显式打开）。
  老安装如果依赖默认值，升级后会变成「只提醒」——这是有意为之，CHANGELOG 里写清楚。
- **描述与注释对齐实际行为**：`package.json` description、`index.js` 头注释里残留的「65% / 70%」全部改成
  「50% / 55%」（按物理窗口算）。
- **README 重写「装」**：先给 GitHub Releases 的 tgz 装法（GUI / `dsh plugin add <tgz>`）+ 自检三件事，
  源码安装降为进阶；补「第一次运行」「升级与卸载」「数据清理」，并提示多模型环境要钉 `model`。
- **`zod` 声明为可选 peer**：状态栏投影用宿主那份 zod；缺了只丢角标，不影响交接（代码本来就有兜底）。
- 「恢复全局默认」弹窗的 50 / 55 改成读实际默认值，profile 改过默认值时不再显示错。
- 冒烟 40 → 41（新增：不写 autoStart 时到硬线不起棒）。

## 1.4.2 — 2026-12-07

**「恢复全局默认」确认弹窗的按钮改成「是 / 否」**（原来「恢复 / 取消」）。纯文案，逻辑不变。

## 1.4.1 — 2026-12-07

**把 1.4.0 改偏的地方掰回来：所有「默认」都按链算，不是全局。**

- **显示方式每条链各记各的**：`current / recent3 / all` 存 `state.chainSettings[链].viewMode`，
  默认 `recent3`；三枚按钮挪到每条链详细内容的上方。原来那组按钮是整块板子共用一个状态。
- **「设为默认」只影响当前这条链**：把当前收尾 / 硬线存成这条链的**复位点**
  （`chainSettings[链].defaults`），并立刻按它生效；别的链一点不受影响。
- **「回归默认」**：丢掉这条链的当前值，回到它自己的复位点；没有复位点就回出厂 50 / 55。
- **「DSH当前会话压缩阈值」**挪到「交接阈值」右侧同一行。
- 顶部新增 **「恢复全局默认」**（在「上下文阈值解释」右边）：确认弹窗后，把所有链恢复成
  50% 收尾 / 55% 硬线；备注、接班预设、显示方式都不动。
- 接口：`POST /thresholds` 新增 `{ setDefault, resetToDefault, viewMode, scope: 'all' }`；
  `GET /chains` 的每条链多回 `viewMode`，`thresholds` 多回 `chainDefault`（复位点）。
- 冒烟 40 条（改成验：链复位点、别的链不受影响、回归默认、显示方式互不影响、全局恢复）。

## 1.4.0 — 2026-12-07

**交接链面板按这一轮的提法重排。** 五件：

- 「交接阈值」去掉冒号；旁边两枚按钮：**回归默认**（这条链恢复全局）、
  **设为默认**（把当前收尾 / 硬线写进 `state.globalDefaults`，所有没单独设的链立刻跟着走，
  不重启就生效）。「DSH 压缩线」改名 **「DSH当前会话压缩阈值」**。
- **接班预设**挪到阈值块右侧（不再占一整行），下拉边缘加内反光。
- 链路默认只显示**最近三棒**（当前 + 前两棒）；顶上三枚按钮：只显示当前 / 显示近三轮 / 显示全部。
- 行内不再重复时间：`交接自：MM-DD HH:MM；交接给：MM-DD HH:MM；上下文：N%`
  （原来「交出 12-06 22:55」和「交接给 x · 12-06 22:55」把同一个时间写了两遍）。
- 会话改名时，那一棒行末标 `（“曾用名”→“现用名”）`；`state.titles` 记最近一次标题，
  占位名（新会话 / New chat）不算曾用名。
- 接口：`POST /thresholds` 新增 `{ scope: 'default', warnPercent, hardPercent }`；`GET /chains`
  的 `defaults` 改读 state（回包多一个 `source: state|config`）。
- 冒烟 40 条（新增：设为默认写 state / 清链设置；改名记曾用名、二次刷新不丢）。

## 1.3.1 — 2026-12-06

**修 1.3.0 的下拉只有「继承源会话」。** `GET /chains` 里那个分支写成了
`let presets = []`，把外层的 `presets()` 服务访问器**遮住**了——`presets()?.list?.()` 当场抛
「presets is not a function」，又被 catch 吞掉，于是名单永远是空数组。

- 改名 `presetList`；catch 里加退路：问 loader 有哪些 `@deepseek-ai/dsh-agent-preset` 行。
- 失败时回包里带 `presetsError`，下次不用猜。
- 冒烟里补一条断言：`/chains` 必须列出可选预设（且含 `code`）。

## 1.3.0 — 2026-12-06

**每条链可以在面板里选「接班预设」了。** 1.2.x 只能全局钉（配置）或者交接时口头指定（参数），
都不是房东要的「设一次、以后照着走」。

- 链路卡里多一行「接班预设：」下拉：`继承源会话`（默认）+ 本机所有可用的 agent 预设
  （名字 + id）。存在 `state.chainSettings[链].preset`，和阈值同一个格子、互不干扰。
- 生效顺序：`handoff_now({preset})`（只这一棒）> 链设置 > 插件配置 > 源会话。
- 接口：`POST /api/dsh-torch/thresholds` 现在也收 `preset`（`''` = 清掉）；只传 `preset`
  不会动阈值，`reset: true` 才整条链清空。`GET /chains` 多回一份 `presets` 名单和每条链的 `preset`。
- 冒烟 39 → 40 条（单独存、单独清、不碰别的链）。

## 1.2.2 — 2026-12-06

**把 1.2.1 的全局钉改掉。** 1.2.1 的 `preset` 是插件配置——**全机器生效**，钉成 `code`
会把「DSH 维护」那条链也一并钉错。房东当晚就问到了这一点。

- `handoff_now` 新参数 `preset`：**只影响这一棒**。优先级 `参数 > 配置 > 源会话`。
- profile 里的 `preset` 改回空（不钉），谁要换预设就在交接时说出来。
- 冒烟 38 → 39 条（这一棒给了 code、下一棒不带又回到源会话）。

## 1.2.1 — 2026-12-06

**接班棒可以钉预设了。** 原来只会沿用源会话：源会话是 `cordis`，一棒接一棒都是 `cordis`，
想从某一棒开始换精简预设没有入口。

- 新配置 `preset`（空 = 沿用源会话）。钉了之后 `create.agentPreset` 用它，起棒核对也按它核。
- 配合 `@local/dsh-tools-deny`：`code` 预设里按名字摘掉 59 条用不上的工具
  （`bili_*` / `comfyui_*` / `sense_*` / `windows_*` / `mcp__bili-duty__*` / `mcp__windows__*`）≈9.4k tok/轮。
- 冒烟 37 → 38 条（钉了用配置、不钉沿用源会话）。

## 1.2.0 — 2026-12-06

**交接棒可以指定模型了，权限也不再越界。** 动机很具体：「DSH 维护」那条链**两次**在交接后起在了千问上。
根因不是插件漏了什么字段，而是**模型选择是全局默认**——谁在顶栏切过一次，之后起的会话都跟着走；
而 `schedule.create` 的 `create` 只认 `cwd` / `agentPreset`，没有模型字段。

- 新配置 `model` / `modelProvider` / `reasoningEffort`：交接前把全局默认改成目标值，
  起完（成功或失败都算）**立刻还原**，事件里记 `model-pin` / `model-restore`。
- 交接文档多一行「模型：这一棒要起的」，接班 prompt 也多一句「顶栏不是它就先切回来」——
  全局默认没有「按会话」的写口，这一闸只能保证「建会话那一刻」的值。
- `forcePermission` **只对房主房间生效**：路人会话继承源会话的权限，不再被替别人的房间
  放宽成 `danger-full-access`。真想跨房间强开，显式加 `forcePermissionAllRooms: true`。
- 冒烟从 34 条加到 **37 条**：钉模型 / 不配就不碰 / 路人不越界。
  单测 34、冒烟 37 全绿。

## 1.1.1 — 2026-12-05

**链名只用一个名字。** 以前一棒改过名，链路卡片就写成「旧名 → 新名」；改名是常事，链名不该跟着越写越长。

- 链名跟**最新一棒**（链尾/在役那棒）的标题走；链尾还没标题时才退回落款里最后一个非空名字。
- 例：`自我介绍 → 巴特勒` 现在只显示 `巴特勒`。

## 1.1.0 — 2026-12-05

**交接按房间分桶、按实时值取预设、起棒前先查撞棒。** 起因是管家工作区的一份 issue：
一条 `E:\` 的会话被 torch 拉进了房主的交接体系（文档写进房主目录、prompt 塞了房主的启动协议、
预设还被带成了旧值）。

- **房间归属**：新配置 `roomRoot` / `workspaceRules`。只有住在 `roomRoot` 里的会话才吃
  `handoffDir` / `readHint` / `registryPath` / `handoffHint`；屋外会话走「路人方案」——
  文档落 `<cwd>/.dsh/handoff/`，三件套清空，prompt 里明说「没有房主协议」。
  文档与事件都标出「协议来源：房主 / 路人」以及本会话的 `cwd`。
  不配 `roomRoot` 的老安装行为不变。
- **预设取实时值**：`header.agentPreset` 是**建会话那一刻**的值，用户在 GUI 里换模式只写
  `agent-preset/selected` 事件与 projcache，header 不跟着改。`presetOf()` 改成
  **projcache → header → composed**；文档里三个来源并列，起棒后回读新会话预设（`preset-check` 事件 +
  文档「起棒核对」一节），不一致就如实标出来（只记不自动改，避免打断接班第一轮）。
- **撞棒闸**：新增 `manualHandoffDirs`。会话里出现往手工交接目录写的工具调用（默认 15 分钟窗口）时，
  `handoff_now` 拒绝并要求 `force: true`；硬线自动交接把「撞棒提示」写进文档。
  `handoff_status` 多一个 `collisions` 视图。
- 交接文档「下一棒第一件事」改成用**这个房间**的 `readHint`（原来只写进 prompt，文档里一直是占位）。

## 1.0.2 — 2026-12-05

**链路面板的视觉分层：一眼分清收尾线、硬线和「哪条是我这条链」。**

（版本号按 12-05 定的口径：`x` 破坏性 / `y` 内容调整 / `z` UI 优化或数值变更——这次只动样式，所以是 `z`。）

- **阈值选框上色**：「收尾」的百分比框用橙黄（`#f5a623`）、「硬线」用橙红（`#ff5a3c`），
  聚焦时带同色光圈；和状态栏的黄/红档位对得上，不用读字也知道哪个是提醒、哪个是强制。
- **说明行去掉重复标题**：卡片顶部不再重复「交接链 / 交接链路」（tab 与设置页本身已经有名字），
  说明文字加大一码、加粗、改用主字号颜色。
- **每条链加灰白内发光**：卡片边缘内侧一层 `inset` 光（`rgba(226,231,240,.10)` 描边 + `.055` 柔光），
  当前所在的那条链仍是绿色描边，两样叠在一起，链与链之间的边界更清楚。

## 1.0.1 — 2026-12-04

**交接不再把旧会话掐在半句上。** 交接发生在旧会话自己的 turn 里；上一版当场 `stopActivity` 归档，
旧会话正在写的收尾内容被直接撕掉（界面上只剩一句 `tool call aborted`）。

（这一版发布时按旧口径命名；按 12-05 定的 `V x.y.z`，它属于「内容调整（非破坏）」一档。发布已出，不回改，后续按新规则。）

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

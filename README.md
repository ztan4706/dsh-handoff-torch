# dsh-handoff-torch

> 给 DeepSeek Harness 用的「会话接力」插件：上下文到线时提醒收尾、写交接文档、起下一棒、继承权限、归档旧会话，
> 并把一棒接一棒的会话串成一条能回看的链。**传火炬，不是断掉重开。**

规则写在文档里只是规则；接在宿主的 `agent/turn-stopping` 上，才是每次真的会执行的闸门。

---

## Install (English)

1. Download `dsh-handoff-torch-<version>.tgz` from [Releases](https://github.com/ztan4706/dsh-handoff-torch/releases).
2. Install it as a local package from **Settings → Plugins**, or run
   `dsh plugin --profile <profile> add <absolute path to the tgz>`.
3. Restart DSH (plugin modules are cached by URL).
4. Verify: `handoff_status()` reports `panel.mounted: true`, the **Handoff chain** tab appears in a conversation,
   and the composer shows `handoff xx%`.

Default behavior is **nudge only** (`autoStart: false`); set `autoStart: true` if you want it to start the
successor session automatically at the hard line. Thresholds are percentages of the provider-reported context window.

## 它做什么

| 触发 | 动作 |
| --- | --- |
| 每轮收尾（`agent/turn-stopping`） | 读 `tokenMeter.contextPressure`，按**物理窗口**算百分比 |
| ≥ warn（默认 50%） | 往本会话投一条提醒（同一会话只投一次）：收尾、写交接、调 `handoff_now` |
| ≥ hard（默认 55%） | 写交接文档（旧会话 id / 上下文 / 预设 / 权限 / **上一轮最后一段输出** / 链路位置）→ 用 `schedule` 起 `new_once`（显式带 `agentPreset`）→ 等新会话出现 → 继承权限 → **等旧会话这一轮说完** → 归档旧会话 → 记 `events.jsonl` |

百分比的分母是 provider 报的 `contextWindow`；读不到窗口时才退回配置里的 `budget`。
界面上还会标出 DSH 自己的自动压缩线（`dsh-compaction-basic` 默认 `min(窗口×0.8, 窗口−256k−64k)`），
那条线撞上去会整段摘要、不可逆——所以交接线要留在它下面。

## 工具

- `handoff_status({limit})` —— 配置、阈值、每个会话的档位、最近 N 条事件、面板接口挂没挂上（`panel`）。**证明插件真的加载了。**
- `handoff_chains({sessionId?, all?})` —— 按需排查本机的交接链路：谁交给了谁、按顺序排开。传自己的 `sessionId` 时**只回你所在的那一条链**并标出「你在第几棒」；要全机所有链传 `all: true`；不传参仍是全部链（兼容）。常规接班**不必**调它——链名与第几棒已在接班 prompt 和交接文档里；只有撞棒排查、`chain_relink` 前这类场合才用。
- `handoff_now({reason?, summary?, force?, dryRun?, preset?, links?, lastOutput?})` —— **模型主动交接**：活停在干净的地方时调它，
  文档 / 下一棒 / 权限继承 / 定时任务改指 / 归档 / 记边一次做完。低于 warn 线或重复交要 `force: true`；
  `dryRun: true` 只写文档、不动作，验收用；`links` 把本轮真正用过的链接写进文档（★，接班者直接用，别重搜）；
  `lastOutput` 显式指定交给下一棒的「上一轮最后一段输出」（提醒之后又做了实质工作时用；不传则自动取提醒前的快照）。
- `handoff_wait({sessionId?, timeoutSeconds?, includeDoc?})` —— **新会话的第一步**：等旧会话把当前这一轮说完
  （它的 agent 转 idle、插件归档它）再返回，顺手把交接文档正文带回来。不传 `sessionId` 就等「把这一棒交给我的那个会话」。
  为的是不把还在写收尾内容的旧会话掐在半句上。
- `chain_relink({from, to, note?})` —— 修链路：把某条会话的「下一棒」改指到别处。只在链断了（比如两个接班撞车）时用；
  认全 id 或 8 位短码；防环、防「一棒两个上一棒」。
- `session_rename({title})` —— 改当前会话的标题。
- `session_archive({sessionId, stopActivity})` —— 归档另一个会话（可逆，GUI 能取消）；拒绝归档调用者自己。

> 注册前会先问宿主：`ctx.tools.get(name)` 已经有同名的、且接口覆盖我们要用的字段，本插件就不再注册，
> 用对面那份（结果在 `handoff_status().externalTools`）。两边都装同名工具也不会撞。

## 交接链

几条链可以同时活着（比如一条管依赖升级、一条管功能开发），各接各的棒。

- 链路不另存一份：就是 `state.sessions[*].handoff.to` 拼出来的图（有环防护，缺行兜底）。
- 工具 `handoff_chains` 是给排查用的：传 `sessionId` 默认只回当前那条链（另带 `chainCount`＝全机链总数），`all: true` 才回全部；常规接班的安全边界由接班 prompt 里的「只接这一条链」及链名／第几棒负责，不必先调它。
- **对话区 tab「交接链」**：竖排时间线，在役在最上面；点一行打开那个会话；归档的会话会问「取消归档并打开？」。
- 链名右边一条**备注**：这条链用来干什么。
- 全归档的链默认收起，点表头展开。
- **每条链自己记显示方式**：默认最近三棒（当前 + 前两棒），详细内容上方三枚按钮切换
  「只显示当前 / 显示近三轮 / 显示全部」，存 `state.chainSettings[链].viewMode`。
- 同一个板子也在 **设置 →「交接链路」**。
- **每条链自己的交接阈值**：卡片里「收尾 / 硬线」两行，各带当前百分比对应的 Token；
  「保存」改当前生效值，「设为默认」把当前值存成这条链的**复位点**（`chainSettings[链].defaults`），
  「回归默认」回到这条链的复位点（没有就回出厂 50 / 55）。接口 `POST /api/dsh-torch/thresholds`。
- 顶部 **「恢复全局默认」**：确认后把所有链恢复成 50% 收尾 / 55% 硬线；备注、预设、显示方式不动。
- 「接班预设」在阈值块右侧，选一次就按这条链走；下拉边缘有内反光。
- 行内只留一份时间：`交接自：日期 时间；交接给：日期 时间；上下文：%`。
- 会话改过名的那一棒，行末标 `（“曾用名”→“现用名”）`。
- 「上下文阈值解释」弹窗：三条线（收尾 / 硬线 / DSH当前会话压缩阈值）并列，说清分母是窗口、缓冲还剩多少。
- 数据走同源 `GET /api/dsh-torch/chains`；客户端不碰文件系统。

## 配置

```yaml
- id: dsh-torch
  config:
    enabled: true       # false = 整个插件不加载（工具 / 面板 / peer 联动都没有）
    budget: 500000      # 只在读不到 contextWindow 时当兜底分母
    warnPercent: 50
    hardPercent: 55
    autoStart: false    # 默认只提醒；要自动起接班就改成 true（会花钱、会新建会话）
    dryRun: false
    cooldownSeconds: 300
    settleMs: 1500      # 旧会话这一轮结束后，隔多久再归档（别在收尾函数里撕掉回话）
    pendingTtlMs: 600000 # 这一轮迟迟不结束时的兜底期限；deadline 会强收非 subagent 的卡死，但绝不自动停掉在途 subagent
    handoffDir: ''      # 空 = <DSH_HOME>/storages/dsh-torch/handoffs
    registryPath: ''    # 可选：接班 prompt 里提醒登记会话的那份表
    forcePermission: '' # 空 = 跟旧会话走
    model: ''           # 固定钉：交接棒要起在哪个模型；空 = 不钉
    modelProvider: ''   # 与 model 配套
    reasoningEffort: '' # 思考强度；空 = 不钉
    inheritModel: true  # 没固定钉时，接班棒继承源会话此刻的模型；false = 跟当时的全局默认
    modelPinMaxMs: 30000 # 等调度器交出明确接班 id 的最长时间；到点必须还原全局默认
    modelPinLeaseMs: 60000 # model-pin.json 的 owner 租约；活锁不抢，过期才允许恢复接管
    readHint: ''        # 可选：接班时先读什么（项目自己的启动约定）
    handoffHint: ''     # 可选：提醒线里“怎么写交接”的那一句
    roomRoot: ''        # 房主协议适用范围；空 = 不校验（老行为）
    workspaceRules: []  # 多房间覆盖：- match: 'E:\\room'，可带 handoffDir / readHint / registryPath / handoffHint
    manualHandoffDirs: []        # 手工交接目录；刚往这里写过东西的会话，handoff_now 要 force: true
    collisionWindowMinutes: 15   # 撞棒判定窗口
    eventsMaxLines: 2000         # events.jsonl 超过 2MB 时只留最近 N 行
    handoffRetentionDays: 0      # >0 时清理默认 handoffs 目录里超过 N 天的文档（自定义 handoffDir 不动）
    maxChains: 200               # state 只留最近 N 条已归档链；0 = 不裁（在役链永远保留）
    handoffSubagents: false      # 子代理 / 侧会话是否也参与交接
    collectLinks: true           # 交接文档附「本轮链接清单」：本轮出现过的 URL / 文件（带行锚点）
    linksMax: 20                 # 链接清单上限
    toolUsage: true              # 按链累计各工具调用次数进 state.chainToolUsage（不进交接文档，handoff_status 可查）
```

**链接留存与工具统计（1.12.0）**：交接那一刻从 `deriveMessages()` 脚本采集，源会话零额外 token。
清单里的目标接班者直接用（`handoff_now` 的 `links` 参数标注的加 ★），同一 URL / 文件别重搜；
`state.chainToolUsage` 按链累计各工具调用次数——「这条链最常用哪些工具」看它，瘦预设的去留也看它。
链接清单只留最近出现的 `linksMax` 条（默认 20），每条不写来源标注；工具统计不进交接文档，完整数据看 `handoff_status.chainToolUsage`。
「上一轮最后一段输出」在投提醒前快照，提醒后的收尾话不会把它顶掉（issue #3）；提醒后又有实质工作就用 `handoff_now` 的 `lastOutput` 显式覆盖。

`readHint` / `registryPath` / `handoffHint` 是给不同工作区留的钩子：插件本身不假设你有固定的启动文件、状态文件或某一份登记表，这些由配置说。

**房间归属（1.1.0）**：配了 `roomRoot` 之后，只有住在这间屋里的会话才吃上面那套房主协议。
别的房间的会话走「路人方案」——交接文档落在它自己的 `<cwd>/.dsh/handoff/`，
`readHint` / `registryPath` / `handoffHint` 一律清空，prompt 里也不会出现房主的启动文件与登记表。
多房间共用一台机器时用 `workspaceRules` 逐屋给配置（最长 `match` 优先）。

## 装（第三方）

DSH 桌面版 / Web 版都可以（需要 `webServer` 才挂链路面板，没有也能交接）。
**不要从 npm 装**——npm 上没有这个包；公开发布只走 GitHub Releases。

1. 打开 [Releases](https://github.com/ztan4706/dsh-handoff-torch/releases)，下载
   `dsh-handoff-torch-<版本>.tgz`（不是 `-src.tar.gz`，那个是整仓源码）。
2. 任选一种装法：
   - 设置 → 插件 → 安装本地包，选那个 tgz；
   - 或命令行：`dsh plugin --profile <profile> add <tgz 的绝对路径>`。
3. **重启 DSH**（插件模块按 URL 缓存，不重启不生效）。
4. 自检三件事：
   - 让模型调 `handoff_status()`：`panel.mounted` 应为 `true`；
   - 设置页出现「交接链路」；
   - 会话状态栏出现 `handoff xx%`。

### 源码安装（开发 / 没有插件管理器时）

1. 把本目录放到任意位置（或 git clone 下来）。
2. `~/.dsh/profiles/<profile>/node_modules/dsh-handoff-torch` 建 junction/symlink 指过去（`link:` 不会自己建）。
3. profile 的 `package.json`：`dependencies` 加 `"dsh-handoff-torch": "link:<本目录>"`，`dsh.profile.bundles` 加一行。
4. profile 的 `cordis.patch.yml` 加一条挂载（见上）。
5. 重启 DSH。

## 第一次运行

- **默认只提醒，不自动起棒**（`autoStart: false`）。到硬线它会写交接文档并提醒，但不会新建会话；
  确认想让它自动接班，再在 profile 里写 `autoStart: true`。
- 默认阈值是窗口的 **50% 收尾 / 55% 硬线**，在「交接链路」里可以按链改。
- **交接模型默认继承源会话**（1.6.1）：起棒前把全局默认换成源会话此刻的模型，起完还原；
  所以每条链照自己那条会话的模型换代，不用为每条链钉配置。
  想固定钉就填 `modelProvider` / `model`（优先于继承）；`inheritModel: false` 退回「跟当时的全局默认」。
- **全局默认是机器级的**（1.6.2）：torch 把「钉 → 起棒 → 还原」排队串行，并在还原前比对；
  如果起棒窗口里有人手动切了默认，torch 会保留他的选择（记 `model-restore-skip`），不盖回去。
- 第一次交接后，`storages/dsh-torch/` 下会出现 `state.json` / `events.jsonl`，`handoffs/` 里是文档。

## 升级与卸载

- **升级**：装新版 tgz（覆盖同一个包名）→ 重启 DSH。`state.json` 会原样保留。
- **卸载**：从 profile 移除 bundle / 依赖 → 重启 DSH。卸载后检查 `dsh-peer` 的设置：
  本插件在加载时会把 peer 的 `handoff` 改成 `off`，正常卸载会还原；如果 **崩溃或强杀** 后卸载，
  可能留在 `off`，那时 peer 也不会再交接。
- **数据清理**：`handoffs/` 下的文档不会自动删；不要了就按目录清，`state.json` 里的链路历史删了就没了。

## 运行环境

| 项 | 要求 | 说明 |
| --- | --- | --- |
| DSH | `>=0.2.2-rc.1 <0.3.0 \|\| 0.4.0-alpha.1 \|\| 0.4.0-rc.1 \|\| 0.4.1-alpha.1`（`engines.dsh`） | 保留旧线；已验到 0.4.1-alpha.1（声明由 `dsh-engine-sync` 2026-12-30 自动补齐，随本版收编；更高版本未声明） |
| Node | `>=22`（`engines.node`） | 桌面版用它自带的 runtime，不用另装 |
| Python | **不需要** | 纯 ESM，没有任何 Python 依赖 |
| 外部服务 | **不需要** | 不连网、不起子进程；只跟宿主自己的 `tokenMeter` / `schedule` / `sessions` / `webServer` 说话；`subagents` 服务可选（只读列后代；缺了走归档拒因兜底） |
| 平台 | Windows / macOS / Linux | 路径一律从 `DSH_HOME` 与配置取，没有写死的盘符 |

## 它会写什么

- `storages/dsh-torch/state.json` —— 每棒的百分比、交接边、每链阈值
- `storages/dsh-torch/model-pin.json` —— 模型闸 WAL（原值/钉值/owner 租约；正常还原后 gate 清空）
- `storages/dsh-torch/events.jsonl` —— 最近发生过什么
- `storages/dsh-torch/notes.json` —— 链备注
- `handoffDir` 下的交接文档（默认 `storages/dsh-torch/handoffs`）

没有网络请求，没有遥测；除了 DSH 自己，不往别处写。

## 安全与数据

- **不联网、不开子进程**；HTTP 只有同源的 `/api/dsh-torch/*`，需要 DSH 自己的登录态。
- **写盘原子化**：`state.json` 经锁内重读、`rev+1`、随机临时文件 `wx`/fsync/rename/回读校验；`notes.json` / peer 的 `settings.json` 也走已验证原子写，POSIX 权限 `0600`。
- **多进程范围（1.9.0 H-01）**：`state.json.lock` 的租约/owner token 只协调**共用同一状态文件且遵守协议的 torch 实例**；宿主自己的 workspace/projcache、别的工具或旧版插件不在此保证内，也不是跨主机强一致。写失败在 `handoff_status.stateHealth` 可见；自动路径的内存 dirty 队列进程死会丢（不冒充持久 outbox）。
- **面板输入校验**：`chainId` 只收 `[A-Za-z0-9_-]`、≤64 字符；`__proto__`、`constructor`、带路径的键直接 400。
- **交接文档含对话内容**（上一轮最后一段输出、会话标题、工作区路径）：`handoffs/` 按敏感目录对待，
  别提交到公开仓库；`handoffRetentionDays` 可以按天清理。

## 已知边界

- 接班会话的权限**不能**在建会话时指定（宿主接口只有 `cwd` 和 `agentPreset`），所以是「建完再补」。
- 归档旧会话**不在**交接那一刻做：交接发生在旧会话自己的 turn 里，带 `stopActivity` 归档会把它正在写的回话掐断。
  所以先记一笔待归档，等 `agent/status` 转 `idle`（或下一次 `turn-stopping`）再归档；`pendingArchives` 在 `handoff_status` 里能看到。
- 旧会话如果在 `pendingTtlMs` 内一直不结束（崩溃/挂起），兜底一般会带 `stopActivity` 强收，事件里标 `why: deadline`。**但在途 subagent 是禁区（1.14.0／issue #4）**：deadline 前先只读列 `subagents` 后代；还有 `running` 的就不强归档、不改 `stopActivity:true`，写 `archive-deferred` 事件，把 deadline 顺延一个 `pendingTtlMs`，待归档留在 `pendingArchives` 等 subagent 结束后走普通非强制归档。交接时已查到的在途 subagent 会写在文档前面（名称/id/层级）；文档会明说完成回报回到旧会话、不自动送进本接班会话。旧宿主没有 `subagents` 服务或正好撞竞态时，先试 `stopActivity:false`，拒因是 subagent 同样转 `archive-deferred`，不靠文案升级强停。
- 新会话应先调 `handoff_wait`：它只看「这一轮结束没有」，不看「文档写好了没有」——文档在起下一棒之前就写好了。
- **交接配置按房间分桶**：没配 `roomRoot` 的安装保持老行为（一份配置对所有工作区生效）；
  配了之后，屋外会话不再写房主目录、也不套用房主的 `readHint`。交接文档「附」表里标着「协议来源：房主 / 路人」。
- **撞棒闸**：会话里出现往 `manualHandoffDirs` **写**的工具调用（write / edit / apply_patch，15 分钟窗口内），
  `handoff_now` 会拒绝并要求 `force: true`；硬线自动交接会**暂停起棒**，只按窗口节流记一条 `collision-blocked` 事件，
  **不再向本人投递提醒**（1.15.2／issue #6：撞上的就是本人写自己的交接文档，再投提醒会每轮自喂成投递风暴）。那种情况下先确认手工那一棒。
- **子代理 / 侧会话**默认不参与交接（`handoffSubagents: false`）：给 delegated child 起接班再归档，
  等于把委派掐在半路。
- DSH 压缩线是按 `dsh-compaction-basic` 的默认参数算的展示值；profile 真改过压缩参数时以 DSH 为准。
- 链路图不另存真相：`state.json` 里的交接边就是唯一来源，删了它历史就没了。
- **交接到不确定结果时宁可停住（H-05/H-08）**：宿主 schedule 没有幂等键。每个源会话至多派发一次 `run`；结果 pending/抛错/无明确 id 会停 `handoffOps[source].phase='unknown'`，不自动重试、不释放闸门、`force` 也不越过，只精确对账已知 id 并告警。确认接班后才写 `handedAt`/边/待归档；改指失败停在 `retarget-failed`，不归档，恢复后只重试仍指向旧会话的项。**rc.2 契约（1.11.0／CAPA-009、010）**：`schedule.run` 成功可返回无 `code` 的任务条目，按条目形状有限等待后继；普通归档第一次仍 `stopActivity:false`，仅当 rc.2 结构化拒绝明确只有 `schedule` 活动且旧会话已闲时，才允许一次受控 `stopActivity:true`（事件 `escalated:schedule-only-idle`）；混有 turn/subagent/job、运行中或普通错误绝不升级，仍退避重试。**1.14.0／issue #4 起，deadline 也只强收非 subagent 的卡死**；有在途 subagent 时记录 `archive-deferred` 并等它们结束，绝不再静默停掉。
- **模型闸只缓解、未根治（H-12）**：宿主创建会话时不能按会话指定模型，本版仍借全局默认。`model-pin.json` 先落 intent 再改默认，确认接班即回读还原；还原失败留 retry/restore-pending；进程死/租约过期由下个实例恢复，当前是第三方值则标 `orphaned` 不覆盖。**崩溃到下次启动恢复之间，新开会话仍可能继承钉值；活锁被占时本轮连建会话都不做（`model-pin-busy`），不是只放弃钉模型。**
- **peer 耦合（H-09）**：只写 `coupling.peer` 记住原值/原字段是否存在；原本 off 不认领，原本无字段则真卸载删键，不猜 auto。崩溃/强杀或 DSH 未启时卸载后的恢复（H-10，报告定级 P1）**本版未做、延后另单**。
- **带 roomRoot 但 cwd 缺失/异常**：未知归属 fail-closed，不写房主 handoffDir，也不回退 `storages/handoffs`；只有已知屋外路人能写自己的 `<cwd>/.dsh/handoff`。
- **焦点跟随后端（F-01）**：`/focus` 新增 `seq/cursor`；`/focus-trace` 是**仅验收/排错**的内存 ring（≤100 条），不落盘、不构成对外常态接口、验收后可静默关闭或撤除。客户端卸载立即探测、单飞轮询、隐藏期归档不补跳；假时钟测试不等同真机 ≤1.5s，真机需下一次自然换棒 trace 复测并单列主线程 Long Task。
- **H-10 延后说明**：跨插件持久设置所有权＋启动补偿（含 DSH 未启时卸载）是独立设计；仍记报告原级 P1，不计入本版已修数（13 项 P1＋L-05＋F-01）。

## License

MIT

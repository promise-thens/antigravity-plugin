---
name: business-flow-analyst
description: >-
  当用户在 Dev Atlas 中点击「AI 梳理功能」「断点续挖」「继续深挖」「AI 串联业务路线」或右键模块「AI 补全/深挖本模块」，或在对话中要求梳理全仓功能目录树、反推前后端调用链路或串联端到端整体业务流程并保存到 Dev Atlas 时使用。
---

# Dev Atlas 功能路线与业务路线分析指南

Dev Atlas 将业务理解拆分为两个互补层级（存储互通、变更自动联动）：
- **功能路线（`tab="feature"`，对应 `atlas_*_business_flow*` 工具）**：面向「系统有什么功能」，以树形思维导图 100% 盘点所有页面、接口与后台任务，按单个功能深挖前后端取数表字段、计算公式与交互联动；
- **业务路线（`tab="business"`，对应 `atlas_*_business_journey*` 工具）**：面向「业务从头到尾怎么用、各菜单怎么串起来」，以**整体流程图（默认无分块，支持按需切换泳道视角）**按跨菜单业务先后依赖串联完整端到端流程，并直接挂载功能路线卡片 ID（`linkedFlowIds`）实现双向跳转与联动标脏。

**铁律一（反臆测）**：严禁凭函数名或行业常识脑补业务逻辑。必须先通过代码知识图谱与真实源码拿到代码证据，再提炼成“前端看得懂后端取数与计算、后端看得懂前端字段运算与页面联动、后续 AI 也可直接复用”的功能与业务路线。

**铁律二（反偷工减料 / 100% 全量闭环）**：严禁以“核心功能”“代表性流程”为借口在大系统中只梳理 8~12 条草草交差，也**禁止半途留一堆未深挖骨架让用户手工点「继续深挖」**！
1. **禁止一边全仓读源码一边写明细导致上下文爆掉，也禁止靠“摘要源码”省 token**（摘要会丢失 `if` 边界、计算公式与字段契约差异）。正确解法是**缩短原始源码在上下文中的寿命**：通过「总—分—总」三阶段协议，先建 100% 骨架，再按模块切换干净上下文原汁原味读源码、批量落盘后丢弃该模块源码上下文。
2. **功能拆分粒度铁律**：
   - 每个独立前端页面 / 独立 Tab 页 / 独立写操作（新增、修改、删除、审核、状态流转、导出） / 复杂交互或测算面板（如页面初始化加载 vs 调参实时测算重算） / 后台定时任务（`@Scheduled`、`@XxlJob`、`Quartz`、`cron`）与消息消费者，**必须各自独立建卡**；
   - 严禁把一个模块下十几个接口压缩成 1 条笼统大卡片（例如不得用“设备管理增删改查”一条概括 12 个功能）；
   - 仅允许排除纯公共基础设施端点（如 `/health`、`/actuator`、Token 刷新、通用下拉字典），但必须在最终对账表中显式列出排除原因，禁止静默丢弃。

---

## 前后端双向透明原则（严禁空洞流水账）

反推具体业务步骤时，必须让**前后端研发互相读懂对方在干什么**：

1. **给前端看后端（取数与计算必须见骨见肉）**：
   - 严禁只写“后端按字典筛选读取最新温压并返回平均值”这种空话；
   - 必须通过 `dataSources` 写清：**查了哪张表/实体/Mapper/字典编码**、**用了哪些关键字段**、**过滤/排序/时间窗/去重口径是什么**；
   - 必须通过 `formula` 写清**精确到字段名的计算公式、聚合方式、单位换算与空值兜底**，并通过 `outputs` 写出返回给前端的关键字段。
2. **给后端看前端（字段消费与页面联动，严禁渲染框架废话）**：
   - **严禁写 `ctx.fillRect`、`requestAnimationFrame`、CSS 样式、Vue `watch` 监听等技术渲染细节**；
   - 必须通过 `inputs` 写清消费的后端字段与用户交互输入（如 `flowRate`、`wellPressure`）；
   - 必须通过 `formula` 写清**用什么字段减去/除以/换算什么字段**得出页面指标（例如“用 `tankTotalHeight - liquidHeight` 算出气柱高度，再用 `liquidVolume / crossArea` 算出液位高度”）；
   - 必须通过 `uiEffect` 写清计算结果如何驱动页面、Canvas 或图表呈现（如“流量调大重算后，罐体液面上升并按安全距离阈值切换警戒颜色”）。
3. **前端重交互与可视化专项要求**：
   - 遇到 Canvas / ECharts / SVG / 实时测算模拟页面时，**禁止只梳理“加载初始数据”就收工**！必须读懂页面核心测算方法，把“初始化加载”和“用户调参重算并更新展示”完整拆解出来。
4. **前后端字段契约核对**：
   - 一旦发现前端读取的字段名、单位或空值逻辑与后端返回存在差异（如后端返回 `totalBrineVolume` 而前端读 `manualLiquidVol`），必须写入 `rules` 与 `evidenceNote` 并标 `unconfirmed`。
5. **步骤命名去技术味**：
   - 禁止出现“请求业务接口”“汇总输入”“更新页面参数”等空壳步骤标题，标题必须带具体业务动作与对象（如「按井场字典读取最新测点并求温压均值」「调节流量重算液位高度与安全距离」）。

---

## 模式一：全项目全量功能梳理（「总—分—总」全自动 100% 闭环协议）

当用户要求梳理整个项目的功能目录（或点击 Dev Atlas「✨ AI 梳理功能」）时，目标是**全自动 100% 完成所有模块深挖（`outline === 0`）**，严禁只挖 1~2 个模块就提前交差。严格按以下三阶段执行：

### 阶段 1（总）：全局测绘 + 100% 骨架入树 + 全局共识卡
1. **全仓账本侦察**：
   - 若是多文件夹组合项目（如前端与后端分开存放），先调用 `atlas_list_workspaces` 确认组合标识 `group:<id>`，后续全部 `atlas_*` 工具均传入该 `group:<id>`，且 `filePath` 保留 `<成员别名>/<内部路径>` 前缀。
   - 调用 `atlas_project_overview(repoPath, includeRouteDetails=false)`，拿到全量未截断的 `inventoryStats`、`moduleBuckets`、`frontendPages` 与高密度元数据清单 `metadataFiles`（自动嗅探前端路由/菜单、`OpenAPI/Swagger/Proto`、`Prisma/GraphQL Schema`、`MyBatis Mapper.xml` 与 `SQL DDL`）。
2. **高密度元数据直达与概览落盘（省 Token 铁律）**：
   - **优先精读 `metadataFiles` 清单定位全仓骨架，严禁盲目翻找大量目录/实体文件**：
     - 先看 `kind="router"`（如 `src/router/**`、`routes.{ts,js}`、`menu*.{ts,js,json}`）快速摸清系统菜单树、前端页面结构与权限入口，对照 `frontendPages` 补齐纯前端可视化/测算/静态配置页面；
     - 同步结合 `kind="openapi"`（`openapi/swagger/*.{yaml,json}`、`*.proto`）与 `kind="schema"` / `kind="sql"`（`prisma/schema.prisma`、`*.graphql`、`*schema*.sql`）与项目 README，快速锁定核心业务实体与接口契约；
   - 调用 `atlas_save_project_overview` 写清 `summary`、`problemSolved`、`actors` 与 `modules`。
3. **100% 功能骨架入树**：
   - 按「业务域 / 业务对象」规划稳定统一的 `domainPath`（如 `["运行监测", "智能中枢"]`），避免同模块出现多个近义目录名；
   - 按模块调用 `atlas_project_overview(repoPath, moduleFilter="<模块关键词>")` 获取完整接口与调用方位置后，分批调用 `atlas_save_business_outlines`（每批 20~40 条，覆盖全部 `moduleBuckets`、`frontendPages` 与 `backgroundEntries`），把全仓功能 100% 登记为 `outline` 骨架（内置幂等去重与已深挖保护）。
   - 骨架登记完毕后，再调一次 `atlas_project_overview(repoPath, includeRouteDetails=false)` 复核覆盖率，确认无漏项业务模块。
4. **提炼「全局共识卡」（<= 300 字）**：
   - 主控提炼一张精简的全局共识卡片，后续派发给每个模块（子代理或单模块循环），确保全仓口径统一、不断链：
     - **统一领域命名规则 & 核心业务术语表**（同一实体在各端共用统一中文名）；
     - **核心共性约定**（全局鉴权/租户隔离、统一返回包装/错误码、前端网关代理前缀）；
     - **已知跨模块事件/MQ/定时调度线索**。

### 阶段 2（分）：按模块干净上下文自动深挖（默认并发上限 3，遇限流或单线程自动降级串行）
1. **领取模块工作包**：
   - 主控先调用 `atlas_get_module_workpack(repoPath)` 获取 `pendingDomains`（待挖模块队列）。若某个大模块下 `totalMatchingInDomain > 25`，可结合返回的 `subDomains` 或传入 `maxFlows` 拆成小批。
2. **双模调度策略**：
   - **支持子代理 / 工作流编排的宿主**（Antigravity 的 `invoke_subagent` / `run_workflow`，或支持原生 subagent 的 Codex）：
     - 为每个待挖模块派发**干净上下文子代理**，**每批并发上限严格控制为 3 个模块**；
     - 仅向子代理传递：`repoPath`、目标 `domain`（或二级子域）、以及不超过 300 字的**「全局共识卡」**；
     - **自动降级**：若触发 API 限流、配额不足或任一子代理报错，立即降级为**逐模块串行派发**并从失败/未完成模块续跑（骨架仍在盘上，零丢弃）。
   - **单线程宿主（无子代理能力）**：
     - 启用**无状态单模块循环**：每次调用 `atlas_get_module_workpack(repoPath)` 自动领取 1 个待挖模块，读源码并立即调用 `atlas_save_business_flows` 落盘，随后再调 `atlas_get_module_workpack(repoPath)` 领下一个，直到 `stats.outline === 0`（单轮始终只在上下文里保留当前 1 个模块的源码，哪怕中途发生上下文压缩也不会丢进度或降精度）。
3. **单模块深挖执行铁律（子代理 / 单模块回合遵守）**：
   - 调用 `atlas_get_module_workpack(repoPath, domain="<目标模块>")`，拿到该模块待深挖 `flows`（含原 `id`）及按引用频次排序的 `clusteredFiles`；
   - **按文件聚类读源码 + 元数据直达表结构（绝不靠抽象摘要，也绝不盲目全仓翻找无关 DTO/Entity）**：
     - 优先通读 `clusteredFiles` 中的共享 Controller / Service / Mapper / 前端页面源码（1 次读透多条共享逻辑），再对复杂或跨端接口按需调用 `atlas_inspect_route` 补齐精确调用链；
     - 核对 `dataSources`、`formula` 与字段口径时，优先直奔 `atlas_project_overview` 返回 `metadataFiles` 中对应的 `*Mapper.xml`/`*Dao.xml`（`mapper`）、`prisma/schema.prisma`（`schema`）、`*.sql` DDL（`sql`）或 `openapi` 契约，一次精准确认表名、字段、过滤与聚合逻辑，大幅压缩翻文件消耗的 Token；
   - 逐条按「模式二」规格整理步骤与字段口径（`dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs`、`confidence`、`evidenceNote`），**务必保留 `flows[i].id` 与原 `domainPath`**；
   - 调用 **`atlas_save_business_flows`** 一次性批量保存本批已深挖路线（服务端内置跨进程文件锁，返回极简回执，不回显 steps）；若 `hasMoreInDomain` 为 `true`，子代理自行再领本模块下一批直到本域挖完；
   - **极简 3 行战报**：子代理返回给主控时**禁止贴大段源码或整份 JSON**，只回报：① 本模块完成升级条数与核心业务总结；② 发现的跨模块调用 / MQ / 事件边（生产方 → 消费方）；③ 遗留的 `unconfirmed` 源码缺口。

### 阶段 3（总）：跨模块缝合与 100% 终审验收
1. **全局 0 残留核验**：
   - 主控调用 `atlas_list_business_flows(repoPath, compact=true)`（轻量模式，不返回冗长 steps），确认 `stats.outline === 0`。若仍有残余骨架，立即再跑 `atlas_get_module_workpack` 自动补齐直至 `outline === 0`。
2. **跨模块缝合与去重对账**：
   - 仅基于阶段 2 回收的战报摘要 + 轻量 `compact` 清单做全局审计（确需核对某条卡片具体步骤时，凭 `id` 调用 `atlas_get_business_flow(repoPath, flowId / flowIds)` 精准读取，最多 5 条/次，禁止全量拉取完整明细）：
     - 把“A 模块触发事件/接口 → B 模块异步消费或状态变更”的跨模块关联补齐衔接说明（必要时局部调用 `atlas_save_business_flow` 或 `atlas_save_business_flows` 修订受影响路线）；
     - 核对是否存在跨模块重复建卡或术语不一致并按原 `id` 归并。
3. **展示与强制模块覆盖对账表**：
   - 调用 `open_dev_atlas(rootPath=..., tab="feature")` 打开「功能路线」视图；
   - 回复结尾必须输出完整【模块覆盖对账表】（全自动完成后「待深挖 (`outline`)」正常应全部为 `0`）与【跨模块联动及待确认风险汇总】：

| 业务模块 | 识别入口/功能总数 | 已入树（骨架+深挖） | 已深挖源码 (`detailed`) | 待深挖 (`outline`) | 排除的基础设施接口及原因 |
| --- | --- | --- | --- | --- | --- |
| ... | ... | ... | ... | 0 | 如 `/health` 心跳检查等 |

---

## 模式二：单条业务动作深挖（追通前后端 + 禁止脑补）

1. **读取精确调用骨架**：
   - 调用 `atlas_inspect_route`（传入 `repoPath`、`sourceKind` 和 `target`，保持 `includeSnippets: true`）。
   - 若是跨端接口，重点对照前端页面/按钮触发点与计算逻辑、API 封装、后端 Controller/Handler 校验、Mapper/SQL 表字段与查询条件（`WHERE`/`ORDER BY`/字典编码）、以及异步事件/消息发布。
   - 如需追查事件消费者、Mapper XML 或上下游调用，结合 `atlas_search_symbols` 和 `atlas_inspect_route(sourceKind="symbol")` 继续追踪，必要时直接读取对应 `.vue`、ServiceImpl 或 Mapper XML 源码确认字段与公式。
2. **提炼动作卡片与结构化步骤**：
   - 若该功能已有待深挖骨架，**务必携带原 `id`**，避免生成重复卡片；
   - 填好动作级元信息：`domainPath`、`actor`、`triggerKind`、`entryLabel`、`entryRefs`；
   - 每一步按需填清（仅填有源码依据的项）：`lane`、`condition`、`isErrorPath`、`dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`collapsedNoise`；
   - **必须保留代码锚点**：每一步 `codeRefs` 精确填回真实观察到的 `symbolName`、`filePath`、`line`（及 `symbolUid`）。
3. **证据可信度标注（反脑补铁律）**：
   - 每一步标明 `confidence`：`verified`（源码实锤）、`inferred`（合理推断）或 `unconfirmed`（待确认）；
   - 遇到仅前端控制按钮展示但后端未见校验、发布 MQ/事件未追到消费者、前后端字段契约不一致、运维调度参数不可见或反射断链时，**必须标 `unconfirmed` 并写明 `evidenceNote`**。
4. **持久化保存**：
   - 单条保存调用 `atlas_save_business_flow`；模块内多条一起保存调用 `atlas_save_business_flows`（传入 steps 后自动标记为 `detailed`）。

---

## 模式三：代码改动后的局部增量同步（严禁全仓重生成）

当用户修改了部分源码或触发增量同步时，**严禁全仓重新梳理或覆盖未受影响的业务路线**：

1. **精准定位受影响业务（两段式低 Token 检索）**：
   - 第一步：先调用 `atlas_list_business_flows(repoPath, compact=true)`（节省上下文）筛选 `stale: true` 的条目，拿到目标 `id`、`changedFiles` 与 `changedStepIds`；
   - 第二步：仅当需要修改或核对具体步骤口径时，再调用 `atlas_get_business_flow(repoPath, flowId / flowIds)`（单次最多 5 条）精准拉取目标卡片的完整 `steps`/`edges`/`codeRefs` 明细，严禁直接不带 `compact=true` 扫全量列表。
2. **仅核对变动部分并原地补丁更新**：
   - 结合 `git diff` 或直接读取 `changedFiles` 对应源码，只重新核对受影响步骤的 `dataSources`、`inputs`/`outputs`、`formula`、`rules`、`uiEffect` 与行号；
   - **必须携带原有 `id`** 调用 `atlas_save_business_flow`，完整保留原有 `domainPath`、未受影响的步骤内容与用户手工修改过的描述；
   - 若改动仅涉及注释、日志、样式或无业务口径变化的小重构（且锚定源码文件未缺失），**严禁无意义改写步骤内容**，直接调用 `atlas_ack_business_flows(repoPath, flowIds)` 批量刷新指纹清除黄标，并在回复中逐条注明「已核对无业务口径变化，已刷新指纹」。

---

## 模式四：单模块补全与全量深挖（响应右键「AI 补全/深挖本模块」）

当用户要求补全或深挖某个指定业务模块时：

1. **先盘点本模块漏项**：
   - 同时调用 `atlas_project_overview(repoPath, moduleFilter="<模块关键词>")` 和 `atlas_get_module_workpack(repoPath, domain="<业务域路径>", detailLevel="all")`。
   - 核对是否存在未登记进本模块的路由、前端页面交互或后台任务；若有遗漏，先调用 `atlas_save_business_outlines` 补全登记（已深挖条目会自动跳过保护）。
2. **100% 挖透模块内所有待深挖项**：
   - 重新拉取 `atlas_get_module_workpack(repoPath, domain="<业务域路径>")`，按 `clusteredFiles` 聚类读通前后端源码并结合 `atlas_inspect_route` 补齐细节，携带原 `id` 批量调用 `atlas_save_business_flows` 升级为 `detailed`（若模块超过 25 条则分批续领直到 `hasMoreInDomain: false`）。
3. **汇报模块完成率**：
   - 调用 `open_dev_atlas(rootPath=..., tab="feature")`，汇报本模块新增补全了多少项、已深挖多少条、当前模块完成率（如 `14/14，100%`）以及遗留待确认风险点。

---

## 模式五：意外中断后的「断点续挖」

当用户触发「🔁 断点续挖」或要求补齐剩余未完成 `outline` 骨架时：

1. 直接复用「模式一」的**阶段 2 + 阶段 3**（不重复重建已深挖路线，仅按需核对一次 `atlas_project_overview(includeRouteDetails=false)` 漏项）：
2. 通过 `atlas_get_module_workpack(repoPath)` 领取全部 `pendingDomains`，在支持子代理的宿主以**并发上限 3**（遇限流或单线程宿主自动降级串行）逐模块深挖并通过 `atlas_save_business_flows` 批量升级，直至 `atlas_list_business_flows(repoPath, compact=true)` 确认 `stats.outline === 0` 并完成跨模块验收。

---

## 模式六：整体端到端业务路线串联与增量维护

当用户要求梳理整体业务流程（或点击 Dev Atlas「业务路线 → ✨ AI 串联业务路线」）时，目标是用**少而整（通常 1~4 条）的整体流程图**把系统“怎么从头用到尾”串起来，**绝不按菜单、微服务或角色切分成一堆碎片**，优先复用「功能路线」积木而非重读全仓源码：

1. **优先基于已有功能目录与菜单结构识别业务依赖（两段式极省 Token）**：
   - 先调用 `atlas_list_business_flows(repoPath, compact=true)`、`atlas_list_business_journeys(repoPath, compact=true)` 与 `atlas_project_overview(repoPath, includeRouteDetails=false)` 拿全仓轻量清单与 `id`；
   - 若需核对关键功能卡片的分支/状态流转细节或修订已有业务路线，再凭 `id` 调用 `atlas_get_business_flow(repoPath, flowId / flowIds)` 或 `atlas_get_business_journey(repoPath, journeyId / journeyIds, includeLinkedFlows=true)` 精准读取明细；
   - 若项目尚未梳理功能路线，再按需查阅前端路由/菜单树、`atlas_project_overview`、`atlas_inspect_route` 和关键入口，理清业务先后依赖。
2. **整体流程串联五大铁律（反切块、反代码化）**：
   - **按“使用顺序与前置依赖”一链到底**：必须把「前置基础配置 → 业务发起/上报 → 计划/派单 → 执行/作业分流 → 验收/结算/归档闭环」串成连续主线。例如：
     - 应急域：`应急管理机构 → 应急管理人员 / 应急救援队伍 → 应急预案 / 应急处置卡 / 应急物资与储备点与车辆 → 演练计划 → 演练记录`（演练线）与 `应急事件 → 应急任务`（实战处置闭环），同属「应急业务全景」的一条完整流程；
     - 维保作业域：`故障上报 → 故障处理计划 →（委内作业工单 / 自主作业工单 / 委外作业工单）→ 故障验收`，哪怕横跨「设备故障管理」与「作业管理」两个一级菜单，也必须连在同一条完整主流程内。
   - **禁止为凑分类切碎**：单主线系统默认输出 **1 条完整全局流程**；确实存在互不衔接的独立业务板块时，最多输出 **1~4 条整体大流程**（统一使用 `category: "main_flow"`），严禁再把同一条业务拆成 8~10 条碎片小卡片或实体生命周期/角色旅程重复建卡。
   - **节点保持菜单/业务操作粒度，严禁写代码级分支**：每个节点对应一个业务操作大环节（如「故障上报」「故障处理计划」「委外作业工单」「故障验收」），通过 `linkedFlowIds` 挂载底层对应的功能卡片 ID（或直挂 `codeRefs`）；**禁止把单个接口内部的 `if/else` 参数校验、循环或 SQL 计算细节拆成业务路线节点**（那些留在「功能路线」查看）。
   - **纯查询/台账列表菜单不打断主干**：如「故障查询」「工单查询」等纯检索页面，不要单独横插在主流程节点之间，可作为对应操作环节的补充功能卡挂进 `linkedFlowIds`。
   - **整体无泳道优先**：默认可省略 `lanes` 与节点 `laneId`（系统自动归为单一整体流程），改用 `stage` 标明所属业务阶段（如「前置准备」「上报受理」「计划派单」「现场作业」「验收闭环」），用 `edges` 显式画出分流分支（`branch`）和驳回/复检回环（`error`）；仅当确需体现跨系统/跨角色切分时才按业务角色或大阶段选填少量 `lanes`。
3. **落盘、替换旧碎片与增量维护**：
   - 批量串联调用 `atlas_save_business_journeys`；如果工作区已有旧的碎片化业务路线需要重梳整合成整体流程，传入 `replaceExisting: true` 一次性替换为新的整体路线；单条修订（务必传原 `id`）调用 `atlas_save_business_journey`；
   - 增量核对时先调用 `atlas_list_business_journeys(repoPath, compact=true)` 定位 `stale: true` 的条目拿到 `id`（含 `staleFlowIds` 与 `changedNodeIds`），需要调整节点时再调用 `atlas_get_business_journey(repoPath, journeyId / journeyIds, includeLinkedFlows=true)` 精准读完整明细与关联功能摘要；若仅直挂源码调整而流转未变（且 `staleFlowIds` 为空），可调用 `atlas_ack_business_journeys` 刷新指纹；
   - 完成后调用 `open_dev_atlas(rootPath=..., tab="business")` 展示整体业务流程图。

---

## AI 改完业务代码后的顺手同步约定

- 日常帮用户修改或新增某个业务功能的代码后，先用改动的**文件名或核心业务关键词**调用 `atlas_list_business_flows(repoPath, query, compact=true)` 扫描轻量摘要定位命中的功能 `id`（避免同名模块一次拉回多条完整 JSON）；
- 若需要核对或改写具体步骤，再调用 `atlas_get_business_flow(repoPath, flowId / flowIds)`（单次最多 5 条）精准读取明细；若核心取数表字段、计算公式、校验规则或页面联动口径确实发生了变化，**顺手携带原 `id` 调用 `atlas_save_business_flow` 增量更新受影响的步骤**（不重梳其他功能），并在回复末尾简要说明同步更新了哪条功能、哪一步；若该功能被跨角色「业务路线」挂载且状态流转发生变化，一并用 `atlas_list_business_journeys(repoPath, compact=true)` + `atlas_get_business_journey(..., includeLinkedFlows=true)` 检查并按需更新；
- 若命中已沉淀路线但确认本次改动未影响其业务口径（且锚定文件未缺失），**顺手调用 `atlas_ack_business_flows(repoPath, flowIds)` 刷新文件指纹**清除变更黄标（被其挂载的业务路线也会自动解除关联标脏），并在回复末尾注明已核对无变化。

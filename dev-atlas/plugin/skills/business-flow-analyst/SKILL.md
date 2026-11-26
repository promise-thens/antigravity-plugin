---
name: business-flow-analyst
description: >-
  当用户在 Dev Atlas 中点击「AI 梳理项目业务」或「AI 反推业务」，或在对话中要求分析项目全貌、反推前后端业务逻辑树与源码调用链路并保存到 Dev Atlas 时使用。
---

# Dev Atlas 全栈业务逻辑树反推指南

**铁律：严禁凭函数名或行业常识臆测业务逻辑。** 必须先通过代码知识图谱与源码片段拿到真实代码证据，再提炼成“前端看得懂后端取数与计算、后端看得懂前端字段运算与页面联动、后续 AI 也可直接复用”的业务逻辑树与调用链路。

## 前后端双向透明原则（严禁空洞流水账）

反推业务时不仅要接通“哪几个文件互相调用”，更要让**前后端研发互相读懂对方在干什么**：

1. **给前端看后端（取数与计算必须见骨见肉）**：
   - 严禁只写“后端按字典筛选读取最新温压并返回平均值”这种空话！
   - 必须通过 `dataSources` 写清：**查了哪张表/实体/Mapper/字典编码**、**用了哪些关键字段**、**过滤/排序/时间窗/去重口径是什么**；
   - 必须通过 `formula` 写清**精确到字段名的计算公式、聚合方式、单位换算与空值兜底**，并通过 `outputs` 写出返回给前端的关键字段。
2. **给后端看前端（字段消费与页面联动，严禁渲染框架废话）**：
   - **严禁写 `ctx.fillRect`、`requestAnimationFrame`、CSS 样式、Vue `watch` 监听等技术渲染细节**！
   - 必须通过 `inputs` 写清消费的后端字段与用户交互输入（如 `flowRate`、`wellPressure`）；
   - 必须通过 `formula` 写清**用什么字段减去/除以/换算什么字段**得出页面要呈现的指标（例如“用 `tankTotalHeight - liquidHeight` 算出气柱高度，再用 `liquidVolume / crossArea` 算出液位高度”）；
   - 必须通过 `uiEffect` 写清这些算出来的字段如何驱动页面、Canvas 或图表表现（如“流量调大重算后，罐体液面上升并按安全距离阈值切换警戒颜色”）。
3. **前端重交互与可视化专项要求**：
   - 遇到 Canvas / ECharts / SVG / 实时测算模拟页面时，**禁止只梳理“加载初始数据”就收工**！必须读懂页面核心测算方法，把“初始化加载”和“用户调参重算并更新展示”完整拆解出来。
4. **前后端字段契约核对**：
   - 一旦发现前端读取的字段名、单位或空值逻辑与后端返回存在差异（如后端返回 `totalBrineVolume` 而前端读 `manualLiquidVol`），必须写入 `rules` 与 `evidenceNote` 并标 `unconfirmed`。
5. **步骤命名去技术味**：
   - 禁止出现“请求业务接口”“汇总输入”“更新页面参数”等空壳步骤标题，标题必须带具体业务动作与对象（如「按井场字典读取最新测点并求温压均值」「调节流量重算液位高度与安全距离」）。

## 模式一：全项目业务梳理（帮新接手研发快速熟悉项目）

当用户需要梳理整个项目“是干嘛的、解决什么问题、有哪些前后端业务”时，按以下顺序执行：

1. **全仓侦察**：
   - 若项目是由多个独立文件夹组成的（如前端与后端分开存放），先调用 `atlas_list_workspaces` 确认对应的组合标识 `group:<id>`，再将该 `group:<id>` 作为 `repoPath` 传入后续所有 `atlas_*` 工具；保存 `codeRefs.filePath` 时请保留工具返回的 `<成员别名>/<内部路径>` 前缀，确保跨仓跳转与文件指纹标脏精准命中。
   - 调用 `atlas_project_overview`（传入 `repoPath`，省略则自动识别当前工作区或组合项目），拿到自动识别出的前端/后端子目录、前后端已配对接口、单端接口、后台定时任务/事件入口（`@Scheduled`、`@XxlJob`、`Quartz`、`cron.schedule`、MQ 消费者等）以及现有业务树骨架。
   - 若项目已有 README 或核心入口文件，结合阅读确认业务背景与领域术语。
2. **沉淀项目业务概览（先回答“这项目是干嘛的”）**：
   - 调用 `atlas_save_project_overview`，写清：
     - `summary`：一句话定位；
     - `problemSolved`：核心解决什么业务问题；
     - `actors`：主要参与角色（如买家、运营、定时任务、外部回调）；
     - `modules`：前后端各子目录的名称、路径、角色（`frontend`/`backend`/`shared`）、技术栈与职责分工。
3. **构建业务逻辑树（先树干，后补全动作卡片）**：
   - 按「业务域 / 业务对象」规划稳定的 `domainPath`（如 `["运行监测", "智能中枢"]`），避免同一模块起多个同义目录名；
   - 既要梳理前端界面按钮/重交互计算发起的动作（`triggerKind: "ui_action"`），也要从 `backgroundEntries` 补齐无前端按钮的后台暗线（`triggerKind: "cron" | "event" | "webhook"`）；
   - 对每条核心动作按下方「模式二」追通前后端调用链与字段计算口径，并调用 `atlas_save_business_flow` 保存。
4. **交付展示**：
   - 完成后调用 `open_dev_atlas(tab="business")` 直接定位「业务路线」视图，用简明中文总结项目定位、业务树分组及标注为待确认的风险点。

## 模式二：单条业务动作反推（追通前后端 + 禁止脑补）

1. **读取精确调用骨架**：
   - 调用 `atlas_inspect_route`（传入 `repoPath`、`sourceKind` 和 `target`，保持 `includeSnippets: true`）。
   - 若是跨端接口，重点对照前端页面/按钮触发点与数据计算逻辑、API 封装、后端 Controller/Handler 校验、Mapper/SQL 表字段与查询条件（`WHERE`/`ORDER BY`/字典编码）、以及异步事件/消息发布。
   - 如需追查事件消费者、Mapper XML 或上下游调用，结合 `atlas_search_symbols` 和 `atlas_inspect_route(sourceKind="symbol")` 继续追踪，必要时直接读取对应 `.vue`、ServiceImpl 或 Mapper XML 源码确认字段与公式。
2. **提炼动作卡片与结构化步骤**：
   - 填好动作级元信息：`domainPath`（业务域路径）、`actor`（发起人）、`triggerKind`（`ui_action | api | cron | event | webhook | manual`）、`entryLabel`（人话入口，如 `"智能中枢 → 安全模拟面板（调整流量）"`）。
   - 为每一步按需填清结构化细节（仅填有源码依据的项，不凑字数）：
     - `lane`（如 `"前端交互"`、`"前端计算"`、`"接口层"`、`"后端取数"`、`"后端计算"`、`"持久化"`、`"异步后续影响"`）、`condition` 与 `isErrorPath`；
     - `dataSources`：`[{ source: "表名/字典/接口", fields: ["字段1", "字段2"], filter: "筛选/排序/时间窗口径" }]`；
     - `inputs` / `outputs`：这一步接收和产出的字段名列表；
     - `formula`：精确到字段的四则运算、聚合或单位换算公式；
     - `rules`：业务校验规则、阈值、空值兜底或前后端字段差异；
     - `uiEffect`：字段如何驱动页面、Canvas 或图表呈现变化（不含渲染框架细节）；
     - `collapsedNoise`：将日志（`logger`）、纯类型转换、日期/字符串格式化等噪音折叠进对应步骤。
   - **必须保留代码锚点**：每一步的 `codeRefs` 精确填回真实观察到的 `symbolName`、`filePath`、`line`（及 `symbolUid`），确保用户在 Dev Atlas 中既能点业务跳源码，也能点共用函数反向看清受影响业务。
3. **证据可信度标注（反脑补铁律）**：
   - 每一步尽量标明 `confidence`：
     - `verified`：在读到的源码里直接看到了完整实现、SQL/字段或计算公式；
     - `inferred`：依据相邻调用链合理推断；
     - `unconfirmed`：存在证据缺口。
   - **典型待确认场景必须标 `unconfirmed` 并写明 `evidenceNote`**：
     - 前端隐藏了按钮，但后端接口未见对应权限或状态校验 → 写明「仅前端控制展示，后端校验待确认」；
     - 后端发布了事件/MQ 消息，但未追到消费者源码 → 写明「已发现事件发布，下游消费者待确认」；
     - 前后端字段契约不一致或存在未解析的动态表/视图 → 写明具体字段差异与待确认点；
     - 外部调度与运维配置（如 XXL-JOB 调度周期 Cron、任务参数、网关转发规则）在源码中不可见 → 写明「需结合调度中心/现场配置确认」；
     - 动态路由/反射调用导致源码链断裂 → 明确指出断在哪个环节。
4. **持久化保存**：
   - 调用 `atlas_save_business_flow` 保存，如有分支/异常路径显式传入 `edges` 并标注 `kind: "branch" | "error" | "async"`。

## 模式三：代码改动后的局部增量同步（严禁全仓重生成）

当用户修改了部分源码或触发增量同步时，**严禁全仓重新梳理或覆盖未受影响的业务路线**：

1. **精准定位受影响业务**：
   - 调用 `atlas_list_business_flows` 读取已保存业务，重点查看 `stale: true` 的条目以及系统计算出的 `changedFiles`（变更文件）和 `changedStepIds`（受影响步骤 ID）。
2. **仅核对变动部分并原地补丁更新**：
   - 结合 `git diff`（或直接读取 `changedFiles` 对应源码），只重新核对受影响步骤的**取数表字段（`dataSources`）、`inputs`/`outputs`、`formula`、`rules`、`uiEffect` 与行号**；
   - **必须携带原有 `id` 调用 `atlas_save_business_flow`**，完整保留原有 `domainPath`、未受影响的步骤内容与用户手工修改过的描述；
   - 若本次代码改动仅涉及注释、日志、样式或无口径变化的小重构（且锚定源码文件未缺失），**严禁无意义改写步骤内容**，直接调用 `atlas_ack_business_flows(repoPath, flowIds)` 批量刷新文件指纹清除变更黄标，并在回复中逐条注明「已核对无业务口径变化，已刷新指纹」。

## AI 改完业务代码后的顺手同步约定

- 日常帮用户修改或新增某个业务功能的代码后，先用改动的**文件名或核心业务关键词**调用 `atlas_list_business_flows(repoPath, query)` 检查是否命中已沉淀的业务路线；
- 若核心取数表字段、计算公式、校验规则或页面联动口径确实发生了变化，**顺手携带原 `id` 调用 `atlas_save_business_flow` 增量更新受影响的步骤**（不重梳其他业务），并在回复末尾简要说明同步更新了哪条业务、哪一步；
- 若命中已沉淀路线但确认本次改动未影响其业务口径（且锚定文件未缺失），**顺手调用 `atlas_ack_business_flows(repoPath, flowIds)` 刷新文件指纹**清除变更黄标，并在回复末尾注明已核对无变化。

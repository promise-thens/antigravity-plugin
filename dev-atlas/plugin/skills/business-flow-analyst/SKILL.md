---
name: business-flow-analyst
description: >-
  当用户在 Dev Atlas 中点击「AI 梳理项目业务」或「AI 反推业务」，或在对话中要求分析项目全貌、反推前后端业务逻辑树与源码调用链路并保存到 Dev Atlas 时使用。
---

# Dev Atlas 全栈业务逻辑树反推指南

**铁律：严禁凭函数名或行业常识臆测业务逻辑。** 必须先通过代码知识图谱与源码片段拿到真实代码证据，再提炼成“新人开发也能秒懂”的项目定位、业务逻辑树与前后端调用链路。

## 模式一：全项目业务梳理（帮新接手研发快速熟悉项目）

当用户需要梳理整个项目“是干嘛的、解决什么问题、有哪些前后端业务”时，按以下顺序执行：

1. **全仓侦察**：
   - 调用 `atlas_project_overview`（传入 `repoPath`，省略则自动识别当前工作区），拿到自动识别出的前端/后端子目录、前后端已配对接口、单端接口、后台定时任务/事件入口（`@Scheduled`、`cron.schedule`、MQ 消费者等）以及现有业务树骨架。
   - 若项目已有 README 或核心入口文件，结合阅读确认业务背景与领域术语。
2. **沉淀项目业务概览（先回答“这项目是干嘛的”）**：
   - 调用 `atlas_save_project_overview`，写清：
     - `summary`：一句话定位；
     - `problemSolved`：核心解决什么业务问题；
     - `actors`：主要参与角色（如买家、运营、定时任务、外部回调）；
     - `modules`：前后端各子目录的名称、路径、角色（`frontend`/`backend`/`shared`）、技术栈与职责分工。
3. **构建业务逻辑树（先树干，后补全动作卡片）**：
   - 按「业务域 / 业务对象」规划稳定的 `domainPath`（如 `["交易", "订单"]`），避免同一模块起多个同义目录名；
   - 既要梳理前端界面按钮发起的动作（`triggerKind: "ui_action"`），也要从 `backgroundEntries` 补齐无前端按钮的后台暗线（`triggerKind: "cron" | "event" | "webhook"`）；
   - 对每条核心动作按下方「模式二」追通前后端调用链并调用 `atlas_save_business_flow` 保存。
4. **交付展示**：
   - 完成后调用 `open_dev_atlas(tab="business")` 直接定位「业务路线」视图，用简明中文总结项目定位、业务树分组及标注为待确认的风险点。

## 模式二：单条业务动作反推（追通前后端 + 禁止脑补）

1. **读取精确调用骨架**：
   - 调用 `atlas_inspect_route`（传入 `repoPath`、`sourceKind` 和 `target`，保持 `includeSnippets: true`）。
   - 若是跨端接口，重点对照前端页面/按钮触发点、API 封装、后端 Controller/Handler 校验、数据库条件更新（如 SQL `WHERE` 中的状态限制）以及异步事件/消息发布。
   - 如需追查事件消费者或上下游调用，结合 `atlas_search_symbols` 和 `atlas_inspect_route(sourceKind="symbol")` 继续追踪。
2. **提炼动作卡片与步骤**：
   - 填好动作级元信息：`domainPath`（业务域路径）、`actor`（发起人）、`triggerKind`（`ui_action | api | cron | event | webhook | manual`）、`entryLabel`（人话入口，如 `"订单详情页 → 取消订单按钮"`）。
   - 将日志（`logger`）、日期/字符串格式化、纯类型转换等噪音折叠进对应步骤的 `collapsedNoise`。
   - 合理设置 `lane`（如 `"前端交互"`、`"接口层"`、`"业务规则校验"`、`"持久化"`、`"异步后续影响"`）、`condition` 与 `isErrorPath`。
   - **必须保留代码锚点**：每一步的 `codeRefs` 精确填回真实观察到的 `symbolName`、`filePath`、`line`（及 `symbolUid`），确保用户在 Dev Atlas 中既能点业务跳源码，也能点共用函数反向看清受影响业务。
3. **证据可信度标注（反脑补铁律）**：
   - 每一步尽量标明 `confidence`：
     - `verified`：在读到的源码里直接看到了完整实现或条件判断；
     - `inferred`：依据相邻调用链合理推断；
     - `unconfirmed`：存在证据缺口。
   - **典型待确认场景必须标 `unconfirmed` 并写明 `evidenceNote`**：
     - 前端隐藏了按钮，但后端接口未见对应权限或状态校验 → 写明「仅前端控制展示，后端校验待确认」；
     - 后端发布了事件/MQ 消息，但未追到消费者源码 → 写明「已发现事件发布，下游消费者待确认」；
     - 动态路由/反射调用导致源码链断裂 → 明确指出断在哪个环节。
4. **持久化保存**：
   - 调用 `atlas_save_business_flow` 保存，如有分支/异常路径显式传入 `edges` 并标注 `kind: "branch" | "error" | "async"`。

---
name: dev-atlas-code-lookup
description: 用 Dev Atlas 查找当前项目的功能实现、函数定义、上下游调用和接口链路。适用于“这段逻辑在哪”“谁调用了它”“这个接口走哪些步骤”等代码定位问题。
---

# 用 Dev Atlas 找代码

- 回答“端到端业务流程怎么走”“核心实体状态怎么流转”“跨角色/跨模块如何协作”时，优先采用**两段式低 Token 检索**：先调用 `atlas_list_business_journeys(repoPath, query, compact=true)` 扫列表拿目标 `id`，再调用 `atlas_get_business_journey(repoPath, journeyId / journeyIds, includeLinkedFlows=true)` 精准读取完整环节节点、状态跃迁及关联功能卡片摘要（单次最多 5 条）；
- 回答“单个功能怎么实现”“后端查哪张表/哪个字段怎么算”“前端页面或 Canvas 指标是怎么算出来的”等问题时，同样优先采用**两段式低 Token 检索**：先调用 `atlas_list_business_flows(repoPath, query, compact=true)` 扫列表定位目标 `id`（避免同名关键词拉回大量无关步骤 JSON），再调用 `atlas_get_business_flow(repoPath, flowId / flowIds)`（单次最多 5 条）精准读取完整步骤、取数来源、计算公式与源码锚点，再结合下方代码工具核对最新源码。
- 当用户把前后端或微服务**多个分开的文件夹组合成一起检索**时，先调用 `atlas_list_workspaces` 查看已保存的组合项目（含 `repoPath: "group:<id>"` 及成员别名映射）；后续调用 `atlas_search_symbols`、`atlas_inspect_route`、`atlas_project_overview`、`atlas_list_business_flows`、`atlas_get_business_flow`、`atlas_list_business_journeys` 或 `atlas_get_business_journey` 时直接传入该 `group:<id>`（或组合名），即可跨多个独立文件夹联合检索、自动配对跨仓前后端接口与追踪调用链。
- 已知函数名、接口或执行流名称时，直接调用 `atlas_inspect_route`，传入对应的 `sourceKind`（`symbol`、`route`、`process`）和 `target`。保留默认的源码片段。
- 只知道功能时，用项目里的标识符或路径片段调用 `atlas_search_symbols(repoPath, query)`（在明确当前工作区或组合项目时可省略 `repoPath` 自动识别）。例如查订单提交，可以从 `order` 或 `submit` 入手。搜索按名称或路径匹配，注意大小写。用户只问位置，给出匹配定义即可。
- 需要继续追踪调用时，根据候选文件选定定义，把返回的 `uid`（组合项目中带 `wsg:<成员别名>::` 前缀）作为 `atlas_inspect_route` 的 `target`，设 `sourceKind="symbol"`。按名称查到同名候选时也可按 UID 重查。
- 用返回的调用关系和源码回答，标出已核对的文件和行号。片段未覆盖定义时按候选位置读源文件。查报错原文、配置值或页面文案时直接做文本搜索；索引缺失、结果为空或与当前源码不符时也可退回文本搜索。
- 只查代码时直接在对话中回答；用户要求沉淀或保存业务路线时，使用插件内置的 `business-flow-analyst`。
- 若本次任务中你顺手修改了业务代码且项目已沉淀业务路线，请在改完后用改动文件名或功能词查一次 `atlas_list_business_flows(repoPath, query, compact=true)` 定位目标 `id`（如需核对或修改步骤再调 `atlas_get_business_flow(repoPath, flowId / flowIds)` 精准读明细）；若取数表字段、计算公式或页面联动口径确实变化，按 `business-flow-analyst` 的局部增量同步模式携带原 `id` 更新受影响步骤并在回复末尾说明；若命中已沉淀路线但确认业务口径未变（且锚定文件未缺失），可直接调用 `atlas_ack_business_flows` 刷新其文件指纹并在回复末尾注明。

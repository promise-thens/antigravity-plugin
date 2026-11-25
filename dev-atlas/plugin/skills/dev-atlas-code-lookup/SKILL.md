---
name: dev-atlas-code-lookup
description: 用 Dev Atlas 查找当前项目的功能实现、函数定义、上下游调用和接口链路。适用于“这段逻辑在哪”“谁调用了它”“这个接口走哪些步骤”等代码定位问题。
---

# 用 Dev Atlas 找代码

- 已知函数名、接口或执行流名称时，直接调用 `atlas_inspect_route`，传入对应的 `sourceKind`（`symbol`、`route`、`process`）和 `target`。保留默认的源码片段。
- 只知道功能时，用项目里的标识符或路径片段调用 `atlas_search_symbols(repoPath, query)`。例如查订单提交，可以从 `order` 或 `submit` 入手。搜索按名称或路径匹配，注意大小写。有明确工作区时传其根目录。用户只问位置，给出匹配定义即可。
- 需要继续追踪调用时，根据候选文件选定定义，把返回的 `uid` 作为 `atlas_inspect_route` 的 `target`，设 `sourceKind="symbol"`。按名称查到同名候选时也可按 UID 重查。
- 用返回的调用关系和源码回答，标出已核对的文件和行号。片段未覆盖定义时按候选位置读源文件。查报错原文、配置值或页面文案时直接做文本搜索；索引缺失、结果为空或与当前源码不符时也可退回文本搜索。
- 只查代码时直接在对话中回答；用户要求沉淀或保存业务路线时，使用插件内置的 `business-flow-analyst`。

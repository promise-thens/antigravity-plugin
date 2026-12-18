---
分类: 设计 DNA 交接卡
标签: [Origami Glass]
---

# 功能名称 · DNA 交接卡

> 新功能没有完整原型时，用这 6 行把它绑定到 Texzi DESIGN.md（Feature-to-DNA Short Handoff Binding Protocol）。

1. **材质层与对齐轨道**：P0 / P1 / P2 / P3 中的哪一层？锚点触发器、共享坐标内缩（如 12 DIP 右沿）、展开方向、溢出收缩顺序。
2. **复用组件与语义 Token**：`local_glass_surface` / `CONTROL_STATES` / `INPUT_FOCUS_WITHIN`；`paper`、`surface-recessed`、`muted-readable`、`glass-description`、`iris`、`ring`。
3. **窄窗与矮窗（335 DIP）**：哪些字段必须保留，哪些收为紧凑标签（保留完整 UIA 名称），与标题栏 / 系统按钮的最小间距。
4. **关键状态**：默认、悬停、选中（区别于键盘高亮）、空结果（≥ 4.5:1）、禁用（附原因）、错误（内联、零数据丢失）、减少透明（1.5 DIP）、高对比。
5. **焦点、键盘与 IME**：初始焦点、方向键 / Enter / Esc 优先级（先 IME 组合，再最内层弹层），关闭后焦点精确回到哪个编辑组 / 窗格。
6. **Windows 原生验证动作**：固定构建 SHA、DPI、浅 / 深 + 宽 / 335 DIP 截图、UIA 树检查、文件字节不变检查，以及仍未验证的环境与需维护者裁决的设计歧义。

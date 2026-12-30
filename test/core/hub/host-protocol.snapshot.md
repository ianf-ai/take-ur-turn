## 机器生成的 Host 协议

本节只列任务流程。首接与阵容来自全部正常可达路径（含打回回路），不表示每个角色必然上场。等待对象不授予操作权限，也不保证立即启动。

### 流程首接与可能角色

- 完整流程（full）从设计中（designing）开始，先由设计者接手；正常路径可能轮到执行者（executor）、设计者（architect）、评审者（reviewer）。
- 已有设计的施工流程（direct）从实现中（implementing）开始，先由执行者接手；正常路径可能轮到执行者（executor）、评审者（reviewer）。
- 免审小改流程（solo）从实现中（implementing）开始，先由执行者接手；正常路径可能轮到执行者（executor）。
- 方案评审流程（design）从设计中（designing）开始，先由设计者接手；正常路径可能轮到设计者（architect）、评审者（reviewer）。

### 当前状态与等待对象

| 当前状态 | 无异常时等待 | 有异常时等待 |
|---|---|---|
| 设计中（designing） | 设计者 | 人 |
| 实现中（implementing） | 执行者 | 人 |
| 评审中（reviewing） | 评审者 | 人 |
| 修订中（revising） | 执行者 | 人 |
| 待人审批（pending_approval） | 人 | 人 |
| 已验收（approved） | 人 | 人 |
| 已关闭（closed） | 无人接手 | 人 |

收回交付：完整流程（full）或已有设计的施工流程（direct）中，评审中（reviewing）时，由执行者（executor），发布说明（note），ack 为非布尔 true（含 false、缺失和其他值） → 进入修订中（revising）；保留此前全部警告。此处为正常可达范围。
收回交付：免审小改流程（solo）中，评审中（reviewing）时，由执行者（executor），发布说明（note），ack 为非布尔 true（含 false、缺失和其他值） → 进入修订中（revising）；保留此前全部警告。正常路径不到该状态；同状态输入仍按此规则折叠。

### 人的动作、条件与警告

以下只列符合人的作者分工且无规则诊断的决定与确认说明；其他组合仍按完整有序规则折叠。ack 仅以布尔 true 为确认。

| 人的动作与适用条件 | 效果 |
|---|---|
| 由人（human），发布说明（note），ack 为布尔 true | 状态保持；只保留此前受保护的表外评审警告。 |
| 由人（human），发布人的决定（decision），关闭（close） | 进入已关闭（closed）；清除此前全部警告。 |
| 待人审批（pending_approval）时，由人（human），发布人的决定（decision），验收（approve） | 进入已验收（approved）；清除此前受保护的表外评审警告，保留其余警告。 |
| 完整流程（full）或已有设计的施工流程（direct）中，待人审批（pending_approval）时，由人（human），发布人的决定（decision），打回（reject） | 进入修订中（revising）；清除此前受保护的表外评审警告，保留其余警告。 |
| 方案评审流程（design）中，待人审批（pending_approval）时，由人（human），发布人的决定（decision），打回（reject） | 进入设计中（designing）；清除此前受保护的表外评审警告，保留其余警告。 |
| 免审小改流程（solo）中，待人审批（pending_approval）时，由人（human），发布人的决定（decision），打回（reject） | 进入实现中（implementing）；清除此前受保护的表外评审警告，保留其余警告。 |

警告保留只作用于此前记录；本条及之后的版本异常和正文诊断仍可新增警告。
基本输入合法的表外记录仍落盘，并叠加 needs_attention；状态效果按现行有序规则计算。接受写入不授予操作权限。

# 常用调查 Query 优化与验收

2026-11-23。此轮完成业务工具及执行约束优化，保留原有运行循环和模拟数据。这里的“支持”指工具可确定性执行，并非真实模型逐题端到端验收通过。

## 已落地

- 原 query_anomalies 按客户、主题关联最新工单，修复一对多工单导致异常重复计数。
- 模型只暴露 5 个业务工具，另有 2 个 Harness 辅助工具。旧查询与计算模块保留为内部实现，不再出现在模型工具列表。
- 新增 inspection_events、load_readings 表，使用 CREATE IF NOT EXISTS 兼容已有数据库；不把旧工单自动转成审核结论，不复制模板当作客户实测。
- 分离审核结论、流程、整改与复检；同时限制事件发生时间、记录时间，历史查询不读取未来录入证据。
- 默认全省筛选，汇总在分页之前完成。连续命中、双主题交集、复检后再命中有明确计算语义。
- 多轮记忆记录 lastSelection（selectionId、过滤条件、总数、是否分页）和最近页客户，提示模型不得用最近一页代替全批。
- 按问题要求匹配评分、曲线、草稿等工具证据，阻止普通异常查询充当评分证据。检查仍为启发式，不保证自然语言每个数字都已校验。

## 合并后的模型入口

| 工具 | 职责 |
|---|---|
| query_anomalies | 异常聚合、客户筛选、演示评分排序 |
| get_customer_detail | sections按需选择evidence、timeline、risk、load，最多5户 |
| query_work_orders | 核查结果、原因统计；includeFeedback=true附带反馈样本评估 |
| get_investigation_reference | kind选择scope、rules、work_orders、curves |
| generate_inspection_drafts | 使用selectionId或显式范围生成草稿，不派单 |

批量查询返回session内持久化selectionId，保存全量客户集合（不是当前页）。草稿沿用它时只可指定阈值与分页，不能重新混入其他范围条件。数据版本变化后集合失效；其他会话不能读取。草稿结果按全量分数排序再分页。

反馈评估的范围限定为地区、截至月与主题；不能同时指定单客户、起始月或工单状态筛选。工具会拒绝含糊的组合，避免模型把全域评估当作某个局部筛选的结果。

## 19 条问题对应能力

| 原编号 | 工具 | 支持与限制 |
|---|---|---|
| 1 | get_investigation_reference(kind=scope)、query_anomalies | 全省/市县分布和变化；本月超范围追问；不能做真实因果归因 |
| 2 | query_anomalies，groupBy=theme | 主题增量、净增量贡献；净增长为0时贡献率为null |
| 3 | query_anomalies、get_customer_detail(sections=timeline) | 截至本月连续命中、历史工单；缺测月份中断连续 |
| 6 | query_work_orders | 分开筛选审核与核查结论；旧快照的审核/结论保持unknown |
| 7 | query_anomalies，recurrenceOnly=true | 以前月份审核通过且复检通过、本月同主题命中；月内顺序未知不判复发 |
| 8 | get_customer_detail(sections=risk) / query_anomalies(sortBy=risk) | 演示评分、逐条件结果、加减分、来源标签冲突与排序 |
| 9 | get_customer_detail(sections=risk) / query_anomalies(sortBy=risk)、get_customer_detail(sections=timeline) | 评分排序后查看历史记录 |
| 10 | get_customer_detail(sections=risk) / query_anomalies(sortBy=risk) | 演示排序和同主题在途单，不能当作正式风险定级 |
| 11 | generate_inspection_drafts | 严格大于阈值、草稿和核查清单；有在途单则关联；无正式派单 |
| 12 | get_customer_detail(sections=load) | 三个月电量、增量、增长率、变异系数；月值为合成 |
| 13 | get_customer_detail(sections=load) | 完整日2–5点电量、占比、平均功率；原因只是待核实假设 |
| 14 | get_customer_detail(sections=load) | 完整实测日与参考模板的归一化形状距离、日总量变异系数；不宣称已验证分类 |
| 15 | get_customer_detail(sections=risk) / query_anomalies(sortBy=risk) | 来源标签、规则复算、演示评分分别展示；无真实模型解释 |
| 16 | query_anomalies，bothThemes=true | 返回双主题交集，区分户数与用户×主题数 |
| 17 | get_customer_detail(sections=timeline) | 历史结论、命中变化、同版本演示分回算；不冒充历史模型快照 |
| 18 | get_customer_detail(sections=timeline)、query_work_orders | 每单最新事件与全部历史；旧快照无法重建完整整改轨迹 |
| 19 | query_work_orders | 最新工单结论筛选及全量原因码分布；未结构化原因计unknown |
| 20 | query_work_orders(includeFeedback=true) | 标签就绪度、演示阈值探索性回放与规则改进建议；没有自动规则发布 |
| 21 | query_work_orders(includeFeedback=true) | 审核标签筛选、排除直接标签泄漏、样本偏差说明；没有训练或发布模型 |

## 演示评分口径

版本 demo-explainable-v1，0–10分，权重仅为实现演示假设，未经业务确认或校准。不是违规概率或已训练模型。

- 合同未到期：1分。
- 送电严格超过3年：3分。
- 运行容量至少315kVA：1分。
- 三个月电量严格大于容量×450小时：3分。
- 截至查询时最新同主题审核查实：加2分；审核正常：减3分，仍需复核反证适用期。
- 最终截到0–10；不属于筛查对象时为0；对象符合但三月电量不完整时为null。
- 夜间条件口径未确认，不参与评分。来源标签不代表长周期规则全部通过。
- 历史比较用同版本回算；当前没有保存实际历史模型评分快照。
- 反馈评估使用核查前一月特征，禁用核查结论加减分。当前档案/月电量仍为合成，不能把回放指标当作生产模型性能。

## 导入客户曲线与核查事件

新增工具默认不会生成客户实测数据或审核结论。数据缺失会明确返回missing/unknown。

```sh
bun run import:evidence /absolute/path/evidence.json
# 可用 DB_PATH 指定另一个数据库；运行中调查存在时拒绝导入；成功新增证据后旧检查点不可恢复，需新建调查。
```

JSON顶层为 events、readings 数组（均可省略）。以下仅为格式样例，不是事实证据；provenance 必须按实际来源填写。每个客户必须已存在。

```json
{
  "events": [{
    "id": "example-event-1",
    "orderId": "example-order-1",
    "customerId": "C2102",
    "theme": "疑似临代正",
    "occurredAt": "2026-10-01",
    "recordedAt": "2026-10-02",
    "workflow": "closed",
    "conclusion": "normal",
    "reviewStatus": "approved",
    "rectification": "not_required",
    "reinspection": "unknown",
    "reasonCode": "continuous_construction",
    "evidence": "仅格式示例：实际导入需填写证据出处",
    "provenance": "synthetic"
  }],
  "readings": [{
    "customerId": "C2102",
    "day": "2026-10-01",
    "slot": 8,
    "kwh": 1,
    "provenance": "synthetic"
  }]
}
```

slot为0–95，每点15分钟电量kWh。slot=8代表02:00–02:15；2–5点对应8–19，共12点。整日缺点不计算完整日占比/三小时功率。仅完整实测日参与模板形状比较；一两天数据不能代表长期规律。

导入使用事务，任意冲突整体回滚；同ID同内容幂等，重复ID不同内容拒绝覆盖；工单不能跨客户或主题改绑。更正核查记录时使用新事件ID。原数据版本升级时，新增证据表和其他业务模拟表一样会被清理；会话数据保留。生产接入前需将真实数据与模拟数据生命周期进一步隔离。

## 验证

- tests/investigation.test.ts：19条问题的工具能力与缺证边界、多工单去重、连续月份缺口、双主题交集、阈值排除、未来证据隔离、日曲线单位、标签泄漏与原子导入。
- tests/harness.test.ts：新增代词评分问题的证据门禁、工具接入主循环与筛选记忆测试。
- 原mock和Harness行为测试保留。
- 检查命令：bun run check、bun test tests、bun run build、bun run format:check。

## 尚需外部业务输入

真实客户历史曲线、结构化审核与复检记录、确认后的夜间规则、业务评分定义或真实模型服务。这些未提供前，系统只能给演示计算、参考比较和证据缺口，不能承诺19类问题全部达到生产可用。

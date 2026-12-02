/** 可复算演示评分：不是经过训练/验证的风险模型，不用于业务定级。 */
import { InvestigationData, monthEnd, shiftMonth } from './data';
export const SCORE_VERSION = 'demo-explainable-v1';

export function riskScore(
  data: InvestigationData,
  id: string,
  month: string,
  includeReview = true,
) {
  const customer = data.customer(id),
    profile = data.profile(id),
    end = monthEnd(month);
  const contractEnd =
    profile.renewal && profile.renewal.effectiveAt <= end
      ? profile.renewal.contractEnd
      : customer.contractEnd;
  const energy = data.energy(id, month);
  const complete = energy.length === 3;
  const quarterKwh = complete ? energy.reduce((s, e) => s + e.kwh, 0) : null;
  const eligible =
    profile.electricityType !== '非临时用电' &&
    !(profile.closedAt && profile.closedAt <= end) &&
    profile.energizedAt <= end;
  const conditions = [
    {
      key: 'eligible',
      label: '临时用电且未销户、已送电',
      actual: eligible,
      threshold: true,
      passed: eligible,
    },
    {
      key: 'contract',
      label: '合同未到期',
      actual: contractEnd,
      threshold: end,
      passed: contractEnd >= end,
    },
    {
      key: 'years',
      label: '送电严格超过3年',
      actual: profile.energizedAt,
      threshold: monthEnd(shiftMonth(month, -36)),
      passed: profile.energizedAt < monthEnd(shiftMonth(month, -36)),
    },
    {
      key: 'capacity',
      label: '容量至少315kVA',
      actual: customer.capacity,
      threshold: 315,
      passed: customer.capacity >= 315,
    },
    {
      key: 'energy',
      label: '近三月电量大于容量×450小时',
      actual: quarterKwh,
      threshold: customer.capacity * 450,
      passed: quarterKwh === null ? null : quarterKwh > customer.capacity * 450,
    },
  ];
  const weights: Record<string, number> = { contract: 1, years: 3, capacity: 1, energy: 3 };
  const contributions = conditions
    .filter((c) => c.key !== 'eligible')
    .map((c) => ({ key: c.key, label: c.label, points: c.passed ? weights[c.key] : 0 }));
  // 仅使用截至当时已审核的最新同主题结论；旧快照文字不自动当作训练标签。
  const reviewed = data
    .latestEvents(id, month)
    .filter((e) => e.theme === '疑似临代正' && e.reviewStatus === 'approved')
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .at(-1);
  if (includeReview && reviewed?.conclusion === 'confirmed') {
    contributions.push({ key: 'review', label: '已审核查实（演示加分）', points: 2 });
  }
  if (includeReview && reviewed?.conclusion === 'normal') {
    contributions.push({
      key: 'counterevidence',
      label: '已审核未发现异常（需重新核实适用期）',
      points: -3,
    });
  }
  const score = !eligible
    ? 0
    : !complete
      ? null
      : Math.max(
          0,
          Math.min(
            10,
            contributions.reduce((s, c) => s + c.points, 0),
          ),
        );
  return {
    customerId: id,
    month,
    asOf: end,
    version: SCORE_VERSION,
    kind: 'demo_heuristic',
    mock: true,
    score,
    scale: [0, 10],
    eligible,
    contributions,
    conditions,
    ruleRecomputed: conditions.some((c) => c.passed === false)
      ? false
      : conditions.some((c) => c.passed === null)
        ? null
        : true,
    sourceLabelHit: data.hits(id, month).some((h) => h.month === month && h.theme === '疑似临代正'),
    nightBranch: { status: 'unknown', reason: '夜间规则单位和天数口径待确认，不计分' },
    qualityFlags: profile.qualityFlags,
    limitations: [
      '权重为产品演示假设，未经业务确认、训练或校准；不是违规概率。',
      '来源命中标签与规则复算分别展示。',
      '历史分数为同版本回算，不是当时保存的模型评分。',
      '数据为样例与合成，缺失三月数据时不输出完整分数。',
    ],
  };
}

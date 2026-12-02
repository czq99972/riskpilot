/** 曲线分析与工单反馈：缺证显式返回，所有总体统计在分页前计算。 */
import { InvestigationData, shiftMonth, monthEnd } from './data';
import { riskScore, SCORE_VERSION } from './risk';

export function analyzeLoad(data: InvestigationData, id: string, month: string) {
  data.customer(id);
  const monthly = data.energy(id, month);
  const mean = monthly.length ? monthly.reduce((s, e) => s + e.kwh, 0) / monthly.length : null;
  const cv = mean
    ? Math.sqrt(monthly.reduce((s, e) => s + (e.kwh - mean) ** 2, 0) / monthly.length) / mean
    : null;
  const readings = data.store.db
    .query<{ day: string; slot: number; kwh: number; provenance: string }, [string, string]>(
      'SELECT day,slot,kwh,provenance FROM load_readings WHERE customerId=? AND substr(day,1,7)=? ORDER BY day,slot',
    )
    .all(id, month);
  const byDay = new Map<string, typeof readings>();
  const invalidDays: string[] = [];
  for (const r of readings) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day) || r.day > monthEnd(month) || r.day < month + '-01') {
      invalidDays.push(r.day);
      continue;
    }
    const rows = byDay.get(r.day) ?? [];
    rows.push(r);
    byDay.set(r.day, rows);
  }
  const days = [...byDay.entries()].map(([day, rows]) => {
    const complete = rows.length === 96;
    const total = rows.reduce((s, r) => s + r.kwh, 0),
      night = rows.filter((r) => r.slot >= 8 && r.slot < 20).reduce((s, r) => s + r.kwh, 0);
    return {
      day,
      complete,
      points: rows.length,
      provenance: rows.every((r) => r.provenance === 'measured')
        ? 'measured'
        : 'synthetic_or_mixed',
      dayKwh: complete ? total : null,
      night02to05Kwh: complete ? night : null,
      nightShare: complete && total > 0 ? night / total : null,
      nightAverageKw: complete ? night / 3 : null,
    };
  });
  const complete = days.filter((d) => d.complete),
    expectedDays = Number(monthEnd(month).slice(-2));
  // 只对完整且全为实测的日曲线做形状参考比较，归一化避免容量差异主导距离。
  const measuredDays = complete.filter((d) => d.provenance === 'measured' && d.dayKwh! > 0);
  let shapeComparison: { referenceId: string; distance: number }[] = [];
  if (measuredDays.length) {
    const shape = Array.from(
      { length: 96 },
      (_, slot) =>
        measuredDays.reduce(
          (sum, d) => sum + byDay.get(d.day)!.find((r) => r.slot === slot)!.kwh / d.dayKwh!,
          0,
        ) / measuredDays.length,
    );
    const templates = data.store.db
      .query<{ id: string; data: string }, []>('SELECT * FROM curve_templates')
      .all();
    shapeComparison = templates
      .map((t) => {
        const points = JSON.parse(t.data).points as { kwh: number }[];
        const total = points.reduce((s, p) => s + p.kwh, 0);
        return {
          referenceId: t.id,
          distance: Math.sqrt(
            points.reduce((s, p, i) => s + (shape[i] - p.kwh / total) ** 2, 0) / 96,
          ),
        };
      })
      .sort((a, b) => a.distance - b.distance);
  }
  const dayMean = measuredDays.length
    ? measuredDays.reduce((s, d) => s + d.dayKwh!, 0) / measuredDays.length
    : null;
  const dailyCV =
    dayMean && measuredDays.length >= 2
      ? Math.sqrt(
          measuredDays.reduce((s, d) => s + (d.dayKwh! - dayMean) ** 2, 0) / measuredDays.length,
        ) / dayMean
      : null;
  return {
    mock: true,
    customerId: id,
    month,
    monthly: monthly.map((e, i) => ({
      ...e,
      change: i ? e.kwh - monthly[i - 1].kwh : null,
      growthRate:
        i && monthly[i - 1].kwh > 0 ? (e.kwh - monthly[i - 1].kwh) / monthly[i - 1].kwh : null,
    })),
    monthlySummary: {
      complete: monthly.length === 3,
      meanKwh: mean,
      coefficientOfVariation: cv,
      provenance: 'synthetic_monthly_values',
    },
    curve: {
      status: readings.length ? 'available' : 'missing',
      expectedDays,
      completeDays: complete.length,
      missingOrIncompleteDays: expectedDays - complete.length,
      invalidDays,
      days,
    },
    shapeComparison: {
      method: '完整实测日归一化96点平均形状与独立模板的RMSE，非分类概率',
      measuredDays: measuredDays.length,
      references: shapeComparison,
      dailyCoefficientOfVariation: dailyCV,
    },
    classification: {
      status: 'insufficient_evidence',
      label: null,
      reason: '尚无经验证的施工/长期稳定用电分类器；曲线特征不能直接认定用途',
    },
    possibleCauses: [
      '连续施工或排水通风等常开设备',
      '施工生活区用电',
      '居民或商业转供',
      '计量、时钟或数据质量问题',
    ],
    limitations: [
      '原因仅是假设，需要现场证据；不能由曲线单独认定违规',
      '未配置夜间判定阈值，不计算规则命中天数',
      '缺客户曲线时不能用独立模板补齐；不完整日不输出全日占比或三小时功率',
    ],
  };
}

interface OrderQuery {
  region: string;
  month: string;
  customerId?: string;
  theme?: string;
  reviewStatus?: string;
  conclusion?: string;
  activeOnly?: boolean;
  fromMonth?: string;
  offset: number;
  limit: number;
}
export function queryOrders(data: InvestigationData, p: OrderQuery) {
  if (p.fromMonth && p.fromMonth > p.month) {
    throw new Error('开始月份不能晚于截止月份');
  }
  if (p.customerId) {
    data.customer(p.customerId);
  }
  const customers = data.customers(p.region).filter((c) => !p.customerId || c.id === p.customerId);
  const rows = customers
    .flatMap((c) => {
      const events = data.latestEvents(c.id, p.month);
      const known = new Set(events.map((e) => e.orderId));
      return [
        ...events.map((e) => ({
          id: e.orderId,
          customerId: c.id,
          theme: e.theme,
          date: e.occurredAt,
          workflow: e.workflow,
          reviewStatus: e.reviewStatus,
          conclusion: e.conclusion,
          rectification: e.rectification,
          reinspection: e.reinspection,
          reasonCode: e.reasonCode,
          evidence: e.evidence,
          source: 'event',
          provenance: e.provenance,
          active: !['closed', 'cancelled'].includes(e.workflow),
        })),
        ...data
          .orders(c.id, p.month)
          .filter((o) => !known.has(o.id))
          .map((o) => ({
            id: o.id,
            customerId: c.id,
            theme: o.theme,
            date: o.updatedAt,
            workflow: o.status,
            reviewStatus: 'unknown',
            conclusion: 'unknown',
            rectification: 'unknown',
            reinspection: 'unknown',
            reasonCode: null as string | null,
            evidence: o.conclusion + '；' + o.evidence,
            source: 'legacy_snapshot',
            provenance: 'synthetic',
            active: ['待核查', '核查中', '整改中'].includes(o.status),
          })),
      ];
    })
    .filter(
      (o) =>
        (!p.theme || o.theme === p.theme) &&
        (!p.reviewStatus || o.reviewStatus === p.reviewStatus) &&
        (!p.conclusion || o.conclusion === p.conclusion) &&
        (!p.activeOnly || o.active) &&
        (!p.fromMonth || o.date.slice(0, 7) >= p.fromMonth),
    )
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  const reasons = new Map<string, number>();
  for (const row of rows) {
    const reason = row.reasonCode ?? '未结构化/未知';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return {
    mock: true,
    scope: p,
    total: rows.length,
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })),
    orders: rows.slice(p.offset, p.offset + p.limit),
    hasMore: p.offset + p.limit < rows.length,
    limitations: [
      '旧快照未提供审核字段，不自动作为已审核样本',
      '未发现异常与证据不足严格区分；旧“未查实”不自动映射为正常',
      '原因统计针对筛选后最新工单状态，不是事件条数',
    ],
  };
}

export function evaluateFeedback(
  data: InvestigationData,
  p: { region: string; month: string; theme: string; candidateThreshold: number },
) {
  if (p.theme !== '疑似临代正') {
    throw new Error('当前候选评分只适用于疑似临代正，合同逾期请使用规则与工单查询');
  }
  const samples = data.customers(p.region).flatMap((c) => {
    // 每客户每主题一个最新审核标签，避免多工单重复计样本。
    const event = data
      .latestEvents(c.id, p.month)
      .filter(
        (e) =>
          e.theme === p.theme &&
          e.reviewStatus === 'approved' &&
          ['confirmed', 'normal'].includes(e.conclusion),
      )
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
      .at(-1);
    if (!event) {
      return [];
    }
    const featureMonth = shiftMonth(event.occurredAt.slice(0, 7), -1);
    const score = riskScore(data, c.id, featureMonth, false);
    return [
      {
        customerId: c.id,
        eventId: event.id,
        label: event.conclusion === 'confirmed' ? 1 : 0,
        featureMonth,
        score: score.score,
        provenance: event.provenance,
      },
    ];
  });
  const usable = samples.filter((s) => s.score !== null);
  const confusion = { truePositive: 0, falsePositive: 0, trueNegative: 0, falseNegative: 0 };
  for (const s of usable) {
    const positive = s.score! > p.candidateThreshold;
    if (s.label === 1) {
      positive ? confusion.truePositive++ : confusion.falseNegative++;
    } else {
      positive ? confusion.falsePositive++ : confusion.trueNegative++;
    }
  }
  const positives = confusion.truePositive + confusion.falseNegative,
    predicted = confusion.truePositive + confusion.falsePositive;
  return {
    mock: true,
    scope: p,
    scoreVersion: SCORE_VERSION,
    trained: false,
    published: false,
    status: usable.length ? 'exploratory_only' : 'insufficient_labels',
    sampleCount: samples.length,
    usableCount: usable.length,
    unknownScoreCount: samples.length - usable.length,
    confusion,
    precision: predicted ? confusion.truePositive / predicted : null,
    recall: positives ? confusion.truePositive / positives : null,
    samples,
    recommendations: [
      '优先确认夜间分支功率/电量单位、阈值与持续天数',
      '对连续施工等已审核正常原因增加现场佐证和适用期限，不能永久豁免',
      '按客户隔离并按时间做训练/验证切分；保留随机抽查样本以评估选择偏差',
      '影子回放候选规则，比较查实率、漏报、工单工作量与数据缺失率',
    ],
    limitations: [
      '当前评分特征来自合成档案/月电量，结果不能用作生产模型指标',
      '只用审核通过的明确正负标签；未审核、证据不足和旧快照排除',
      '使用核查前一个月特征且排除核查加减分，避免直接标签泄漏',
      '只有被核查样本，存在选择偏差；本结果不是独立留出集评估',
      '未实现模型训练或规则自动发布',
    ],
  };
}

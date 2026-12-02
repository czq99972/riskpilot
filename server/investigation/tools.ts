/** 调查工具契约：业务聚合在服务端完成，不依赖模型遍历分页进行全量统计。 */
import { z } from 'zod';
import type { ToolDefinition } from '../../shared/types';
import { Store } from '../db';
import { InvestigationData, monthEnd, themes } from './data';
import { riskScore, SCORE_VERSION } from './risk';
import { analyzeLoad, queryOrders, evaluateFeedback } from './workflow';

const month = z.enum(['2026-08', '2026-09', '2026-10']);
const region = z.enum(['全省', '甲市', '乙市', '丙市', '丁市', '戊市']);
const customerId = z.string().regex(/^C\d{4}$/);
const theme = z.enum(themes);
const scope = { region: region.default('全省'), month };
const page = {
  offset: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(50).default(20),
};
const selection = {
  ...scope,
  theme: theme.optional(),
  bothThemes: z.boolean().optional(),
  minConsecutiveMonths: z.number().int().min(1).max(36).optional(),
  recurrenceOnly: z.boolean().optional(),
  minScoreExclusive: z.number().min(0).max(10).optional(),
};
export const schemas = {
  get_data_scope: z.object({}).strict(),
  query_investigation: z
    .object({
      ...selection,
      ...page,
      compareMonth: month.optional(),
      groupBy: z.enum(['region', 'county', 'theme']).default('region'),
      sortBy: z.enum(['customer', 'risk']).default('customer'),
      repeatedOnly: z.boolean().optional(),
      status: z.enum(['待核查', '核查中', '整改中', '已整改', '未查实', '无法整改']).optional(),
    })
    .strict(),
  get_customer_timeline: z.object({ customerId, month, compareMonth: month.optional() }).strict(),
  query_risk_scores: z
    .object({
      ...scope,
      ...page,
      customerId: customerId.optional(),
      minScoreExclusive: z.number().min(0).max(10).optional(),
      compareMonth: month.optional(),
    })
    .strict(),
  analyze_load_profile: z.object({ customerId, month }).strict(),
  query_work_orders: z
    .object({
      ...scope,
      ...page,
      customerId: customerId.optional(),
      theme: theme.optional(),
      reviewStatus: z.enum(['approved', 'pending', 'rejected']).optional(),
      conclusion: z.enum(['confirmed', 'normal', 'insufficient', 'unknown']).optional(),
      activeOnly: z.boolean().optional(),
      fromMonth: month.optional(),
    })
    .strict(),
  generate_inspection_drafts: z
    .object({
      ...selection,
      ...page,
      minScoreExclusive: z.number().min(0).max(10),
      customerIds: z.array(customerId).min(1).max(50).optional(),
    })
    .strict(),
  evaluate_inspection_feedback: z
    .object({
      ...scope,
      theme: theme.default('疑似临代正'),
      candidateThreshold: z.number().min(0).max(10).default(6),
    })
    .strict(),
};
export const investigationSchemas: Record<string, z.ZodTypeAny> = schemas;

export const properties: Record<string, unknown> = {
  region: { type: 'string', enum: ['全省', '甲市', '乙市', '丙市', '丁市', '戊市'] },
  month: { type: 'string', enum: ['2026-08', '2026-09', '2026-10'] },
  compareMonth: { type: 'string', enum: ['2026-08', '2026-09', '2026-10'] },
  fromMonth: { type: 'string', enum: ['2026-08', '2026-09', '2026-10'] },
  customerId: { type: 'string', pattern: '^C[0-9]{4}$' },
  customerIds: {
    type: 'array',
    items: { type: 'string', pattern: '^C[0-9]{4}$' },
    minItems: 1,
    maxItems: 50,
  },
  theme: { type: 'string', enum: [...themes] },
  bothThemes: { type: 'boolean' },
  recurrenceOnly: { type: 'boolean' },
  activeOnly: { type: 'boolean' },
  minConsecutiveMonths: { type: 'integer', minimum: 1, maximum: 36 },
  minScoreExclusive: { type: 'number', minimum: 0, maximum: 10 },
  candidateThreshold: { type: 'number', minimum: 0, maximum: 10 },
  offset: { type: 'integer', minimum: 0, maximum: 10000 },
  limit: { type: 'integer', minimum: 1, maximum: 50 },
  groupBy: { type: 'string', enum: ['region', 'county', 'theme'] },
  reviewStatus: { type: 'string', enum: ['approved', 'pending', 'rejected'] },
  conclusion: { type: 'string', enum: ['confirmed', 'normal', 'insufficient', 'unknown'] },
};
const descriptions: Record<keyof typeof schemas, string> = {
  get_data_scope:
    '查看数据覆盖月份、地区、数据来源和缺失能力；本月不在覆盖内时先追问，不能替换月份。',
  query_investigation:
    '全省/地区异常分布与增长贡献、主题交集、连续命中、复检后再命中筛选。汇总为全量筛选结果，客户列表分页；统计单位用户×主题。',
  get_customer_timeline:
    '客户截至月份的异常、工单、审核、整改、复检时间线；可比较两个月命中与演示评分，旧快照不代表审核记录。',
  query_risk_scores:
    '查询并解释0–10分演示评分，按分数降序；不是已训练模型或业务定级。返回条件、贡献、反证、缺失数据及可选同版本历史回算。',
  analyze_load_profile:
    '分析客户近三个月月电量和当月96点曲线；没有客户曲线则返回缺证，不使用模板冒充实测。',
  query_work_orders:
    '按客户、主题、审核结论、时间查询工单并全量统计原因。审核事件与未审核旧快照明确分开，可筛选在途单。',
  generate_inspection_drafts:
    '为疑似临代正演示评分严格大于阈值的用户生成核查草稿和现场要点。已有在途单则关联原单，不生成重复新单；不派单、不提交。',
  evaluate_inspection_feedback:
    '评估核查反馈用于规则/评分改进的可用性，回放候选分数阈值。仅使用审核通过明确标签，预测特征排除核查结论防泄漏；不训练、不发布模型。',
};
export const investigationLabels = Object.fromEntries(
  Object.entries(descriptions).map(([k, v]) => [k, v.split('。')[0]]),
);
export const investigationDefinitions: ToolDefinition[] = Object.entries(schemas).map(
  ([name, schema]) => ({
    type: 'function',
    function: {
      name,
      description: descriptions[name as keyof typeof schemas],
      parameters: {
        type: 'object',
        properties: Object.fromEntries(Object.keys(schema.shape).map((k) => [k, properties[k]])),
        required: Object.entries(schema.shape)
          .filter(([, s]) => !s.isOptional())
          .map(([k]) => k),
        additionalProperties: false,
      },
    },
  }),
);

export class InvestigationTools {
  readonly data: InvestigationData;
  constructor(readonly store: Store) {
    this.data = new InvestigationData(store);
  }

  execute(name: string, args: unknown): unknown {
    const data = this.data;
    if (name === 'get_data_scope') {
      schemas.get_data_scope.parse(args);
      return {
        mock: true,
        months: ['2026-08', '2026-09', '2026-10'],
        regions: ['甲市', '乙市', '丙市', '丁市', '戊市'],
        latestMonth: '2026-10',
        scoreVersion: SCORE_VERSION,
        scoreKind: 'demo_heuristic',
        customerCurveRows: this.store.db
          .query<{ n: number }, []>('SELECT COUNT(*) n FROM load_readings')
          .get()!.n,
        reviewEventCount: this.store.db
          .query<{ n: number }, []>('SELECT COUNT(*) n FROM inspection_events')
          .get()!.n,
        limitations: [
          '月份、地区与客户身份含合成，不支持真实增长归因',
          '既有工单未提供独立审核事件',
          '夜间阈值尚未确认；无训练模型、无正式派单工具',
        ],
      };
    }
    if (name === 'query_investigation') {
      const p = schemas.query_investigation.parse(args);
      const collect = (m: string) =>
        data.customers(p.region).flatMap((c) => {
          const hits = data.hits(c.id, m).filter((h) => h.month === m);
          if (p.bothThemes && !themes.every((t) => hits.some((h) => h.theme === t))) {
            return [];
          }
          const score =
            p.minScoreExclusive === undefined && p.sortBy !== 'risk'
              ? null
              : riskScore(data, c.id, m).score;
          if (
            p.minScoreExclusive !== undefined &&
            (score === null || score <= p.minScoreExclusive)
          ) {
            return [];
          }
          return hits
            .filter((h) => !p.theme || h.theme === p.theme)
            .filter(
              (h) =>
                !p.repeatedOnly || data.hits(c.id, m).filter((x) => x.theme === h.theme).length > 1,
            )
            .filter(
              (h) =>
                !p.status ||
                (data.orders(c.id, m).find((o) => o.theme === h.theme)?.status ?? '待核查') ===
                  p.status,
            )
            .filter(
              (h) =>
                !p.minConsecutiveMonths || data.streak(c.id, m, h.theme) >= p.minConsecutiveMonths,
            )
            .filter((h) => !p.recurrenceOnly || data.recurrence(c.id, m, h.theme).confirmed)
            .map((h) => ({
              customerId: c.id,
              name: c.name,
              region: c.region,
              county: c.county,
              theme: h.theme,
              consecutiveMonths: data.streak(c.id, m, h.theme),
              hitMonths: data
                .hits(c.id, m)
                .filter((x) => x.theme === h.theme)
                .map((x) => x.month),
              activeOrders: data.activeOrders(c.id, m, h.theme),
              recurrence: data.recurrence(c.id, m, h.theme),
              score,
            }));
        });
      const rows = collect(p.month),
        previous = p.compareMonth ? collect(p.compareMonth) : [];
      if (p.sortBy === 'risk') {
        rows.sort(
          (a, b) => (b.score ?? -1) - (a.score ?? -1) || a.customerId.localeCompare(b.customerId),
        );
      }
      const key = (r: (typeof rows)[number]) => r[p.groupBy];
      const keys = [...new Set([...rows, ...previous].map(key))].sort();
      const delta = p.compareMonth ? rows.length - previous.length : null;
      const groups = keys.map((k) => {
        const now = rows.filter((r) => key(r) === k),
          prev = previous.filter((r) => key(r) === k);
        return {
          key: k,
          current: now.length,
          uniqueCustomers: new Set(now.map((r) => r.customerId)).size,
          previous: p.compareMonth ? prev.length : null,
          change: p.compareMonth ? now.length - prev.length : null,
          netContribution:
            p.compareMonth && delta !== 0 ? (now.length - prev.length) / delta! : null,
        };
      });
      return {
        mock: true,
        scope: p,
        unit: '用户×主题',
        total: rows.length,
        uniqueCustomers: new Set(rows.map((r) => r.customerId)).size,
        repeated: rows.filter((r) => r.hitMonths.length > 1).length,
        previous: p.compareMonth ? previous.length : null,
        change: delta,
        groups,
        customers: rows.slice(p.offset, p.offset + p.limit),
        offset: p.offset,
        hasMore: p.offset + p.limit < rows.length,
        comparable: !p.compareMonth || p.compareMonth === p.month,
        limitations: [
          '跨月历史及地区分配含合成，数量贡献不代表真实原因',
          '连续月份截至本期，缺失月份中断连续；无记录不等于确认未命中',
          '复发要求此前月份有审核通过且复检通过事件；当前缺少事件时不能认定不存在复发',
        ],
      };
    }
    if (name === 'get_customer_timeline') {
      const p = schemas.get_customer_timeline.parse(args);
      if (p.compareMonth && p.compareMonth > p.month) {
        throw new Error('历史比较月份不能晚于当前月份');
      }
      const customer = data.customer(p.customerId),
        hits = data.hits(p.customerId, p.month),
        events = data.events(p.customerId, p.month);
      const previous = p.compareMonth ? riskScore(data, p.customerId, p.compareMonth) : null,
        current = riskScore(data, p.customerId, p.month);
      return {
        mock: true,
        customer,
        month: p.month,
        hits,
        events,
        legacySnapshots: data.orders(p.customerId, p.month),
        latestByOrder: data.latestEvents(p.customerId, p.month),
        activeOrders: data.activeOrders(p.customerId, p.month),
        recurrence: themes.map((theme) => ({
          theme,
          ...data.recurrence(p.customerId, p.month, theme),
        })),
        comparison: previous
          ? {
              previous,
              current,
              delta:
                current.score === null || previous.score === null
                  ? null
                  : current.score - previous.score,
              newlyHitThemes: hits
                .filter(
                  (h) =>
                    h.month === p.month &&
                    !hits.some((old) => old.month === p.compareMonth && old.theme === h.theme),
                )
                .map((h) => h.theme),
            }
          : null,
        limitations: [
          '旧工单仅为快照，不能还原所有历史状态；最新事件按工单分别返回',
          '没有审核事件时，不能将文字结论认定为已审核结果',
          '评分变化是同一演示版本回算，不是历史模型评分变化',
        ],
      };
    }
    if (name === 'query_risk_scores') {
      const p = schemas.query_risk_scores.parse(args);
      if (p.compareMonth && p.compareMonth > p.month) {
        throw new Error('历史比较月份不能晚于当前月份');
      }
      const customers = p.customerId
        ? [data.customer(p.customerId)].filter((c) => p.region === '全省' || c.region === p.region)
        : data
            .customers(p.region)
            .filter((c) =>
              data.hits(c.id, p.month).some((h) => h.month === p.month && h.theme === '疑似临代正'),
            );
      const scored = customers.map((c) => {
        const current = riskScore(data, c.id, p.month),
          previous = p.compareMonth ? riskScore(data, c.id, p.compareMonth) : null;
        return {
          ...current,
          previous,
          delta:
            previous && previous.score !== null && current.score !== null
              ? current.score - previous.score
              : null,
          activeOrders: data.activeOrders(c.id, p.month, '疑似临代正'),
        };
      });
      const rows = scored
        .filter(
          (s) =>
            p.minScoreExclusive === undefined ||
            (s.score !== null && s.score > p.minScoreExclusive),
        )
        .sort(
          (a, b) => (b.score ?? -1) - (a.score ?? -1) || a.customerId.localeCompare(b.customerId),
        );
      return {
        mock: true,
        scope: p,
        total: rows.length,
        unknownScoreCount: scored.filter((s) => s.score === null).length,
        customers: rows.slice(p.offset, p.offset + p.limit),
        hasMore: p.offset + p.limit < rows.length,
        ranking: '仅演示评分排序；在途工单应关联原单，非正式业务风险定级',
      };
    }
    if (name === 'analyze_load_profile') {
      const p = schemas.analyze_load_profile.parse(args);
      return analyzeLoad(data, p.customerId, p.month);
    }
    if (name === 'query_work_orders') {
      const p = schemas.query_work_orders.parse(args);
      return queryOrders(data, p);
    }
    if (name === 'evaluate_inspection_feedback') {
      const p = schemas.evaluate_inspection_feedback.parse(args);
      return evaluateFeedback(data, p);
    }
    if (name === 'generate_inspection_drafts') {
      const p = schemas.generate_inspection_drafts.parse(args);
      // 显式ID必须全部存在，避免静默丢掉用户选中的客户。
      p.customerIds?.forEach((id) => data.customer(id));
      const candidates = data
        .customers(p.region)
        .filter((c) => {
          const hits = data.hits(c.id, p.month).filter((h) => h.month === p.month);
          return (
            (!p.customerIds || p.customerIds.includes(c.id)) &&
            hits.some((h) => h.theme === '疑似临代正') &&
            (!p.theme || hits.some((h) => h.theme === p.theme)) &&
            (!p.bothThemes || themes.every((t) => hits.some((h) => h.theme === t))) &&
            (!p.minConsecutiveMonths ||
              data.streak(c.id, p.month, p.theme ?? '疑似临代正') >= p.minConsecutiveMonths) &&
            (!p.recurrenceOnly || data.recurrence(c.id, p.month, p.theme ?? '疑似临代正').confirmed)
          );
        })
        .map((c) => ({ customer: c, risk: riskScore(data, c.id, p.month) }));
      const selected = candidates
        .filter((x) => x.risk.score !== null && x.risk.score > p.minScoreExclusive)
        .sort(
          (a, b) => b.risk.score! - a.risk.score! || a.customer.id.localeCompare(b.customer.id),
        );
      return {
        mock: true,
        submitted: false,
        persisted: false,
        total: selected.length,
        unknownScoreCount: candidates.filter((x) => x.risk.score === null).length,
        hasMore: p.offset + p.limit < selected.length,
        drafts: selected.slice(p.offset, p.offset + p.limit).map(({ customer, risk }) => {
          const active = data.activeOrders(customer.id, p.month, '疑似临代正');
          return {
            draftKey: `${customer.id}:${p.month}:${SCORE_VERSION}`,
            customerId: customer.id,
            month: p.month,
            title: `${customer.name}疑似临代正现场核查草稿`,
            action: active.length ? 'attach_to_existing' : 'new_draft',
            existingOrders: active,
            score: risk.score,
            scoreVersion: SCORE_VERSION,
            evidence: risk.conditions,
            checklist: [
              '核对现场实际用途、施工阶段、停复工安排和夜间施工许可',
              '核查是否存在居民入住、商业经营或向正式负荷转供，记录照片与访谈来源',
              '核对合同、续签生效时间、送电日期、容量及正式用电手续',
              '获取客户实测连续多日96点数据，核验凌晨2–5点负荷及表计质量',
              '复核历史核查反证及整改复检状态；不能仅凭演示评分判定违规',
            ],
            limitations: risk.limitations,
          };
        }),
      };
    }
    throw new Error('未注册调查工具：' + name);
  }
}

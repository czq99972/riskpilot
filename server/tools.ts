/** 模型仅看到五个业务入口；旧查询与计算模块作为内部实现保留。 */
import { z } from 'zod';
import type { ToolDefinition } from '../shared/types';
import { Store } from './db';
import { ToolRegistry as BusinessTools } from './business-tools';
import { schemas as internal, properties as sharedProperties } from './investigation/tools';
import { checkpointDataset } from './seed';

export { regions, months } from './business-tools';
const month = z.enum(['2026-08', '2026-09', '2026-10']);
const sections = ['evidence', 'timeline', 'risk', 'load'] as const;
const objectSchemas = {
  query_anomalies: internal.query_investigation.extend({
    view: z.enum(['summary', 'customers']).default('summary'),
  }),
  get_customer_detail: z
    .object({
      customerIds: z
        .array(z.string().regex(/^C\d{4}$/))
        .min(1)
        .max(5),
      month,
      compareMonth: month.optional(),
      sections: z.array(z.enum(sections)).min(1).max(4).default(['evidence']),
    })
    .strict(),
  query_work_orders: internal.query_work_orders.extend({
    includeFeedback: z.boolean().default(false),
    candidateThreshold: z.number().min(0).max(10).optional(),
  }),
  get_investigation_reference: z
    .object({
      kind: z.enum(['scope', 'rules', 'work_orders', 'curves']),
      month: month.optional(),
      compareMonth: month.optional(),
      offset: z.number().int().min(0).max(50).optional(),
      limit: z.number().int().min(1).max(5).optional(),
    })
    .strict(),
  generate_inspection_drafts: internal.generate_inspection_drafts
    .partial({ month: true, minScoreExclusive: true })
    .extend({ selectionId: z.string().uuid().optional() }),
};
const properties: Record<string, unknown> = {
  ...sharedProperties,
  sortBy: { type: 'string', enum: ['customer', 'risk'] },
  repeatedOnly: { type: 'boolean' },
  status: { type: 'string', enum: ['待核查', '核查中', '整改中', '已整改', '未查实', '无法整改'] },
  view: { type: 'string', enum: ['summary', 'customers'] },
  customerIds: {
    type: 'array',
    items: { type: 'string', pattern: '^C[0-9]{4}$' },
    minItems: 1,
    maxItems: 5,
  },
  sections: {
    type: 'array',
    items: { type: 'string', enum: [...sections] },
    minItems: 1,
    maxItems: 4,
  },
  includeFeedback: { type: 'boolean' },
  selectionId: { type: 'string', format: 'uuid' },
  kind: { type: 'string', enum: ['scope', 'rules', 'work_orders', 'curves'] },
};
const descriptions: Record<keyof typeof objectSchemas, string> = {
  query_anomalies:
    '查询异常分布、增长贡献与客户集合。可筛选主题交集、连续/反复命中、复发和分数；sortBy=risk按演示评分排序。全量聚合后分页，返回selectionId供后续草稿沿用完整集合。评分非真实模型。',
  get_customer_detail:
    '按需读取最多5户客户详情。sections可选evidence基础证据、timeline核查整改历史、risk逐条件评分解释、load月电量/分时曲线。仅返回所选章节；没有曲线明确缺证，分数仅演示。',
  query_work_orders:
    '查询核查结论、审核、整改和在途工单，分页前统计原因。includeFeedback=true额外返回全省/地区同主题反馈样本评估，不是训练或发布模型；旧快照不视为审核记录。',
  get_investigation_reference:
    '读取调查参考：scope数据覆盖；rules规则版本（必填month）；work_orders独立工单案例；curves典型曲线。参考案例和模板不能当作客户实测证据。',
  generate_inspection_drafts:
    '生成疑似临代正核查草稿，不提交、不派单。有selectionId时沿用完整筛选集合，只可补充minScoreExclusive与分页；否则必填month与minScoreExclusive。严格大于阈值，有在途工单则关联原单。',
};
export const labels: Record<string, string> = {
  query_anomalies: '查询异常与核查优先级',
  get_customer_detail: '读取客户调查详情',
  query_work_orders: '查询工单与核查反馈',
  get_investigation_reference: '读取规则与调查参考',
  generate_inspection_drafts: '生成核查工单草稿',
};
export const definitions: ToolDefinition[] = Object.entries(objectSchemas).map(
  ([name, schema]) => ({
    type: 'function',
    function: {
      name,
      description: descriptions[name as keyof typeof objectSchemas],
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.keys(schema.shape).map((k) => [
            k,
            k === 'customerIds' && name === 'generate_inspection_drafts'
              ? sharedProperties[k]
              : properties[k],
          ]),
        ),
        required: Object.entries(schema.shape)
          .filter(([, v]) => !v.isOptional())
          .map(([k]) => k),
        additionalProperties: false,
      },
    },
  }),
);

export class ToolRegistry {
  readonly business: BusinessTools;
  constructor(
    readonly store: Store,
    readonly sessionId?: string,
  ) {
    this.business = new BusinessTools(store);
  }

  validate(name: string, args: unknown): Record<string, unknown> {
    const schema = objectSchemas[name as keyof typeof objectSchemas];
    if (!schema) {
      throw new Error('未注册工具：' + name);
    }
    const p = schema.parse(args);
    if (name === 'get_investigation_reference') {
      const r = p as z.infer<typeof objectSchemas.get_investigation_reference>;
      if (r.kind === 'rules' && !r.month) {
        throw new Error('查询规则必须指定month');
      }
    }
    if (name === 'query_work_orders') {
      const r = p as z.infer<typeof objectSchemas.query_work_orders>;
      if (
        r.includeFeedback &&
        (r.customerId || r.fromMonth || r.reviewStatus || r.conclusion || r.activeOnly)
      ) {
        throw new Error(
          '反馈评估仅支持地区、截止月份和主题范围，请单独查询，不能混入客户/状态/起始月筛选',
        );
      }
      if (!r.includeFeedback && r.candidateThreshold !== undefined) {
        throw new Error('candidateThreshold需要includeFeedback=true');
      }
    }
    if (name === 'generate_inspection_drafts') {
      const r = p as z.infer<typeof objectSchemas.generate_inspection_drafts>;
      if (!r.selectionId && (!r.month || r.minScoreExclusive === undefined)) {
        throw new Error('请提供selectionId，或month和minScoreExclusive');
      }
      if (r.selectionId) {
        const keys = Object.keys(args as Record<string, unknown>);
        if (
          keys.some((k) => !['selectionId', 'minScoreExclusive', 'offset', 'limit'].includes(k))
        ) {
          throw new Error('selectionId已确定范围，请勿同时指定其他筛选条件');
        }
      }
    }
    return p;
  }

  execute(name: string, args: unknown): unknown {
    // 运行时再次校验；selectionId参数的默认值只在验证后注入一次。
    const p = args as Record<string, unknown>;
    if (name === 'query_anomalies') {
      const { view, ...filters } = objectSchemas.query_anomalies.parse(p);
      const query = {
        ...filters,
        theme: filters.theme ?? (filters.sortBy === 'risk' ? '疑似临代正' : undefined),
      };
      const result = this.business.execute('query_investigation', query) as {
        total: number;
        customers: { customerId: string }[];
        hasMore: boolean;
        [key: string]: unknown;
      };
      let selectionId: string | undefined;
      if (this.sessionId) {
        const ids = new Set<string>();
        for (let offset = 0; offset < result.total; offset += 50) {
          const page = this.business.execute('query_investigation', {
            ...query,
            offset,
            limit: 50,
          }) as { customers: { customerId: string }[] };
          page.customers.forEach((c) => ids.add(c.customerId));
        }
        selectionId = crypto.randomUUID();
        this.store.db.run('INSERT INTO investigation_selections VALUES(?,?,?,?,?,?)', [
          selectionId,
          this.sessionId,
          checkpointDataset(this.store.db),
          JSON.stringify(query),
          JSON.stringify([...ids]),
          new Date().toISOString(),
        ]);
      }
      return {
        ...result,
        region: query.region,
        month: query.month,
        compareMonth: query.compareMonth,
        selectionId,
        view,
        ...(view === 'summary' ? { customers: [], hasMore: false } : {}),
        scoreKind:
          filters.sortBy === 'risk' || filters.minScoreExclusive !== undefined
            ? 'demo_heuristic'
            : undefined,
      };
    }
    if (name === 'get_customer_detail') {
      const r = objectSchemas.get_customer_detail.parse(p);
      if (r.compareMonth && r.compareMonth > r.month) {
        throw new Error('历史比较月份不能晚于当前月份');
      }
      return {
        mock: true,
        month: r.month,
        sections: r.sections,
        customers: r.customerIds.map((id) => {
          if (!this.store.db.query('SELECT id FROM customers WHERE id=?').get(id)) {
            throw new Error('客户不存在：' + id);
          }
          const row: Record<string, unknown> = { customerId: id };
          for (const section of new Set(r.sections)) {
            if (section === 'evidence') {
              row.evidence = this.business.execute('get_customer_evidence', {
                customerIds: [id],
                month: r.month,
              });
            }
            if (section === 'timeline') {
              row.timeline = this.business.execute('get_customer_timeline', {
                customerId: id,
                month: r.month,
                compareMonth: r.compareMonth,
              });
            }
            if (section === 'risk') {
              row.risk = this.business.execute('query_risk_scores', {
                customerId: id,
                month: r.month,
                compareMonth: r.compareMonth,
              });
            }
            if (section === 'load') {
              row.load = this.business.execute('analyze_load_profile', {
                customerId: id,
                month: r.month,
              });
            }
          }
          return row;
        }),
      };
    }
    if (name === 'query_work_orders') {
      const { includeFeedback, candidateThreshold, ...filters } =
        objectSchemas.query_work_orders.parse(p);
      const orders = this.business.execute('query_work_orders', filters) as Record<string, unknown>;
      return {
        ...orders,
        ...(includeFeedback
          ? {
              feedback: this.business.execute('evaluate_inspection_feedback', {
                region: filters.region,
                month: filters.month,
                theme: filters.theme ?? '疑似临代正',
                candidateThreshold,
              }),
            }
          : {}),
      };
    }
    if (name === 'get_investigation_reference') {
      const r = objectSchemas.get_investigation_reference.parse(p);
      if (r.kind === 'scope') {
        return this.business.execute('get_data_scope', {});
      }
      if (r.kind === 'rules') {
        return this.business.execute('get_rules', { month: r.month, compareMonth: r.compareMonth });
      }
      return this.business.execute('get_reference_material', {
        kind: r.kind,
        offset: r.offset,
        limit: r.limit,
      });
    }
    if (name === 'generate_inspection_drafts') {
      const { selectionId, ...r } = objectSchemas.generate_inspection_drafts.parse(p);
      if (!selectionId) {
        return this.business.execute(name, r);
      }
      const selection = this.store.db
        .query<{ dataset: string; filters: string; customerIds: string }, [string, string]>(
          'SELECT dataset,filters,customerIds FROM investigation_selections WHERE id=? AND sessionId=?',
        )
        .get(selectionId, this.sessionId ?? '');
      if (!selection) {
        throw new Error('本会话中没有该筛选集合');
      }
      if (selection.dataset !== checkpointDataset(this.store.db)) {
        throw new Error('筛选集合的数据版本已变化，请重新查询');
      }
      const filters = JSON.parse(selection.filters) as Record<string, unknown>,
        ids = JSON.parse(selection.customerIds) as string[];
      const threshold = r.minScoreExclusive ?? filters.minScoreExclusive;
      if (typeof threshold !== 'number') {
        throw new Error('请明确minScoreExclusive阈值');
      }
      // 完整集合可能超过单次工具参数上限；后端分批计算后统一排序分页。
      const drafts: { customerId: string; score: number; [key: string]: unknown }[] = [];
      let unknownScoreCount = 0;
      for (let i = 0; i < ids.length; i += 50) {
        const batch = this.business.execute(name, {
          month: filters.month,
          region: filters.region,
          minScoreExclusive: threshold,
          customerIds: ids.slice(i, i + 50),
          limit: 50,
        }) as { drafts: typeof drafts; unknownScoreCount: number };
        drafts.push(...batch.drafts);
        unknownScoreCount += batch.unknownScoreCount;
      }
      drafts.sort((a, b) => b.score - a.score || a.customerId.localeCompare(b.customerId));
      return {
        mock: true,
        selectionId,
        submitted: false,
        persisted: false,
        total: drafts.length,
        unknownScoreCount,
        hasMore: r.offset + r.limit < drafts.length,
        drafts: drafts.slice(r.offset, r.offset + r.limit),
      };
    }
    throw new Error('未注册工具：' + name);
  }
}

/** 业务工具层：定义稽查查询的参数校验、查询口径和结构化返回值。 */

import { z } from 'zod';
import type { ToolDefinition } from '../shared/types';
import { Store } from './db';
import {
  investigationDefinitions,
  investigationSchemas,
  investigationLabels,
  InvestigationTools,
} from './investigation/tools';

export const regions = ['甲市', '乙市', '丙市', '丁市', '戊市'] as const;

export const months = ['2026-08', '2026-09', '2026-10'] as const;

const scope = z
  .object({
    region: z.enum(regions),
    month: z.enum(months),
    compareMonth: z.enum(months).optional(),
  })
  .strict();

const query = scope.extend({
  view: z.enum(['summary', 'customers']),
  repeatedOnly: z.boolean().optional(),
  status: z.enum(['待核查', '核查中', '整改中', '已整改', '未查实', '无法整改']).optional(),
  offset: z.number().int().min(0).max(200).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

const evidence = z
  .object({
    customerIds: z
      .array(z.string().regex(/^C\d{4}$/))
      .min(1)
      .max(5),
    month: z.enum(months),
  })
  .strict();

const referenceQuery = z
  .object({
    kind: z.enum(['work_orders', 'curves']),
    offset: z.number().int().min(0).max(50).optional(),
    limit: z.number().int().min(1).max(5).optional(),
  })
  .strict();

const rules = z.object({ month: z.enum(months), compareMonth: z.enum(months).optional() }).strict();

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const monthProperty = { type: 'string', enum: months };

const scopeProperties = {
  region: { type: 'string', enum: regions },
  month: monthProperty,
  compareMonth: monthProperty,
};

export const definitions: ToolDefinition[] = [
  ...investigationDefinitions,
  {
    type: 'function',
    function: {
      name: 'get_reference_material',
      description:
        '读取来源表的独立工单案例或96点典型曲线。工单没有客户关联键，曲线没有客户和日期，只作参考，不能当成被调查客户的事实。',
      parameters: schema(
        {
          kind: { type: 'string', enum: ['work_orders', 'curves'] },
          offset: { type: 'integer', minimum: 0, maximum: 50 },
          limit: { type: 'integer', minimum: 1, maximum: 5 },
        },
        ['kind'],
      ),
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rules',
      description: '核对指定月份和比较月份的临电主题规则版本及适用范围。',
      parameters: schema({ month: monthProperty, compareMonth: monthProperty }, ['month']),
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_anomalies',
      description:
        '查询模拟临电异常。summary返回同口径趋势、类型分布和处置状态；customers返回客户线索及跨期命中，可筛选重复命中或状态。只允许数据覆盖月份。',
      parameters: schema(
        {
          ...scopeProperties,
          view: { type: 'string', enum: ['summary', 'customers'] },
          repeatedOnly: { type: 'boolean' },
          status: {
            type: 'string',
            enum: ['待核查', '核查中', '整改中', '已整改', '未查实', '无法整改'],
          },
          offset: { type: 'integer', minimum: 0, maximum: 200 },
          limit: { type: 'integer', minimum: 1, maximum: 30 },
        },
        ['region', 'month', 'view'],
      ),
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_customer_evidence',
      description:
        '按查询结果里的真实客户编号读取合同、电量、历史异常、工单和证据。每次最多5户，返回历史证据适用限制。',
      parameters: schema(
        {
          customerIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
          month: monthProperty,
        },
        ['customerIds', 'month'],
      ),
    },
  },
];

export const labels: Record<string, string> = {
  ...investigationLabels,
  get_reference_material: '读取独立参考案例与典型曲线',
  get_rules: '核对规则与统计口径',
  query_anomalies: '查询异常与历史命中',
  get_customer_evidence: '关联客户证据与核查工单',
};

interface Row {
  id: string;
  name: string;
  county: string;
  theme: string;
  repeatMonths: number;
  status: string;
  orderId: string | null;
}

export class ToolRegistry {
  constructor(readonly store: Store) {}

  rows(region: string, month: string): Row[] {
    return this.store.db
      .query<Row, [string, string]>(
        `SELECT c.id,c.name,c.county,a.theme,
    (SELECT COUNT(DISTINCT h.month) FROM anomalies h WHERE h.customerId=c.id AND h.theme=a.theme AND h.month<=a.month) repeatMonths,
    COALESCE(w.status,'待核查') status,w.id orderId FROM (SELECT DISTINCT customerId,month,theme FROM anomalies) a JOIN customers c ON c.id=a.customerId LEFT JOIN work_orders w ON w.id=(SELECT w2.id FROM work_orders w2 WHERE w2.customerId=c.id AND w2.theme=a.theme AND substr(w2.updatedAt,1,7)<=a.month ORDER BY w2.updatedAt DESC,w2.id DESC LIMIT 1) WHERE c.region=? AND a.month=? ORDER BY c.id`,
      )
      .all(region, month);
  }

  validate(name: string, args: unknown): Record<string, unknown> {
    const schemas: Record<string, z.ZodTypeAny> = {
      ...investigationSchemas,
      get_rules: rules,
      query_anomalies: query,
      get_customer_evidence: evidence,
      get_reference_material: referenceQuery,
    };

    if (!schemas[name]) {
      throw new Error('未注册工具：' + name);
    }
    return schemas[name].parse(args);
  }

  profile(id: string): { qualityFlags: string[]; [key: string]: unknown } {
    const row = this.store.db
      .query<{ data: string }, [string]>('SELECT data FROM customer_profiles WHERE customerId=?')
      .get(id);

    return row ? JSON.parse(row.data) : { qualityFlags: [] };
  }

  execute(name: string, args: unknown, sessionId?: string): unknown {
    const db = this.store.db;

    if (investigationSchemas[name]) {
      return new InvestigationTools(this.store).execute(name, args);
    }

    if (name === 'get_rules') {
      const p = rules.parse(args);

      return {
        source: 'rule_versions',
        mock: true,
        datasetVersion: 'reference-v2',
        month: p.month,
        compareMonth: p.compareMonth,
        rules: db.query('SELECT * FROM rule_versions').all(),
        comparable: !p.compareMonth || p.compareMonth === p.month,
        ruleVersionSame: true,
        screeningDate: '各月最后一天，合同到期日期严格早于该日才算逾期',
        note: '10月包含97户来源标签快照，8–9月为合成历史，不是实际业务趋势。比较仅供演示；来源标签可能与字段冲突，不能把变化解释为真实业务原因。夜间分支单位/天数口径待确认，不自动重跑。',
      };
    }

    if (name === 'get_reference_material') {
      const p = referenceQuery.parse(args),
        table = p.kind === 'work_orders' ? 'reference_orders' : 'curve_templates';

      const total = db.query<{ n: number }, []>('SELECT COUNT(*) n FROM ' + table).get()!.n;

      const items = db
        .query<{ id: string; data: string }, [number, number]>(
          'SELECT * FROM ' + table + ' ORDER BY rowid LIMIT ? OFFSET ?',
        )
        .all(p.limit ?? 3, p.offset ?? 0)
        .map((row) => ({ id: row.id, ...JSON.parse(row.data) }));

      return {
        mock: true,
        kind: p.kind,
        total,
        offset: p.offset ?? 0,
        hasMore: (p.offset ?? 0) + (p.limit ?? 3) < total,
        items,
        note: '独立参考资料，不存在与当前客户的真实关联。曲线为单日模板，不能推断整月夜间命中天数。',
      };
    }

    if (name === 'query_anomalies') {
      const p = query.parse(args);

      const rows = this.rows(p.region, p.month);

      const previous = p.compareMonth ? this.rows(p.region, p.compareMonth) : [];

      if (sessionId) {
        this.store.setContext(sessionId, {
          region: p.region,
          month: p.month,
          compareMonth: p.compareMonth,
        });
      }
      if (p.view === 'customers') {
        const filtered = rows.filter(
          (r) => (!p.repeatedOnly || r.repeatMonths > 1) && (!p.status || r.status === p.status),
        );

        const offset = p.offset ?? 0,
          limit = p.limit ?? 12;

        const page = filtered.slice(offset, offset + limit);

        if (sessionId) {
          this.store.setContext(sessionId, { lastCustomerIds: page.map((r) => r.id) });
        }
        return {
          source: 'anomalies + customers + work_orders',
          mock: true,
          ...p,
          total: filtered.length,
          offset,
          hasMore: offset + limit < filtered.length,
          customers: page.map((row) => ({ ...row, profile: this.profile(row.id) })),
          note: 'repeatMonths 指同一用户同一主题截至本期命中的月份数；不代表全部连续，也不代表违规查实。',
        };
      }

      return {
        source: 'anomalies / customerId+month+theme去重',
        mock: true,
        region: p.region,
        month: p.month,
        compareMonth: p.compareMonth,
        total: rows.length,
        previous: p.compareMonth ? previous.length : null,
        change: p.compareMonth ? rows.length - previous.length : null,
        units: '用户×主题；同月真重复已剔除，不跨期去重',
        screenedPopulation: db
          .query<{ n: number }, [string]>(
            `SELECT COUNT(*) n FROM customers c JOIN customer_profiles p ON p.customerId=c.id WHERE c.region=? AND json_extract(p.data,'$.electricityType')!='非临时用电' AND json_extract(p.data,'$.accountStatus')!='已销户'`,
          )
          .get(p.region)!.n,
        uniqueCustomers: new Set(rows.map((r) => r.id)).size,
        qualityFlaggedCustomers: new Set(
          rows.filter((r) => this.profile(r.id).qualityFlags.length > 0).map((r) => r.id),
        ).size,
        datasetVersion: 'reference-v2',
        comparable: !p.compareMonth || p.compareMonth === p.month,
        types: ['合同逾期', '疑似临代正'].map((theme) => ({
          theme,
          current: rows.filter((r) => r.theme === theme).length,
          previous: p.compareMonth ? previous.filter((r) => r.theme === theme).length : null,
        })),
        states: ['待核查', '核查中', '整改中', '已整改', '未查实', '无法整改'].map((status) => ({
          status,
          count: rows.filter((r) => r.status === status).length,
        })),
        repeated: rows.filter((r) => r.repeatMonths > 1).length,
        trend: months
          .filter((m) => m <= p.month)
          .map((month) => ({ month, count: this.rows(p.region, month).length })),
        note: '单位为用户×主题，同户可命中两主题。10月含来源异常标签；8–9月为合成历史，跨月增减仅供演示。工单仅使用截至统计月已存在的合成记录；来源工单没有关联键。来源字段冲突需核查。',
      };
    }

    if (name === 'get_customer_evidence') {
      const p = evidence.parse(args);

      if (sessionId) {
        this.store.setContext(sessionId, { lastCustomerIds: p.customerIds });
      }
      return {
        source: 'customers + energy + anomalies + work_orders',
        mock: true,
        customers: p.customerIds.map((id) => {
          const customer = db.query('SELECT * FROM customers WHERE id=?').get(id);

          if (!customer) {
            return { id, error: '未找到该客户' };
          }
          return {
            customer,
            profile: this.profile(id),
            energy: db
              .query(
                'SELECT month,kwh FROM energy WHERE customerId=? AND month<=? ORDER BY month DESC LIMIT 24',
              )
              .all(id, p.month),
            history: db
              .query(
                'SELECT DISTINCT month,theme,ruleVersion FROM anomalies WHERE customerId=? AND month<=? ORDER BY month',
              )
              .all(id, p.month),
            workOrders: db
              .query('SELECT * FROM work_orders WHERE customerId=? AND substr(updatedAt,1,7)<=?')
              .all(id, p.month),
            limitations: [
              'profile.source内为来源字段；客户身份/地区、历史月电量与关联工单均明确标为合成。',
              'profile.renewal仅在effectiveAt之后有效；客户表保留原始合同到期日。',
              '来源工单与典型96点曲线无客户关联，不可当作本户事实；夜间单位和命中天数口径待确认。',
              '历史未查实不能永久排除本期风险；已整改不等于复检通过。',
            ],
          };
        }),
      };
    }

    throw new Error(`未注册的工具：${name}`);
  }
}

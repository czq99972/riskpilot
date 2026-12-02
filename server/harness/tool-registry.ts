/** 工具注册层：将业务工具接入调度器，并注册计划更新、完整结果回读两个内置工具。 */

import { z } from 'zod';
import { Store } from '../db';
import { ToolRegistry, definitions, labels } from '../tools';
import type { Checkpoint, Emit, PlanItem, ToolSpec } from './types';

const planSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            step: z.string().trim().min(1).max(150),
            status: z.enum(['pending', 'in_progress', 'completed']),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict()
  .refine(
    (p) => p.steps.filter((s) => s.status === 'in_progress').length <= 1,
    '最多一个进行中的步骤',
  );

const readSchema = z
  .object({
    artifactId: z.string().uuid(),
    offset: z.number().int().min(0).max(10000000).optional(),
    limit: z.number().int().min(100).max(8000).optional(),
  })
  .strict();

export function createToolSpecs(
  store: Store,
  sessionId: string,
  state: Checkpoint,
  emit: Emit,
): ToolSpec[] {
  const registry = new ToolRegistry(store, sessionId);

  const specs: ToolSpec[] = definitions.map((definition) => ({
    definition,
    label: labels[definition.function.name],
    concurrency: ['query_anomalies', 'get_customer_detail', 'generate_inspection_drafts'].includes(
      definition.function.name,
    )
      ? 'exclusive'
      : 'shared',
    cacheable: true,
    validate: (args) => registry.validate(definition.function.name, args),
    execute: (args, child) => {
      child.throwIfAborted();

      return registry.execute(definition.function.name, args);
    },
    commit: (args, result) => {
      if (definition.function.name === 'query_anomalies') {
        const data = result as {
          selectionId?: string;
          customers: { customerId: string }[];
          total: number;
          hasMore: boolean;
        };
        store.setContext(sessionId, {
          region: args.region,
          month: args.month,
          compareMonth: args.compareMonth,
          lastSelection: {
            selectionId: data.selectionId,
            filters: args,
            total: data.total,
            hasMore: data.hasMore,
          },
          lastCustomerIds: [...new Set(data.customers.map((c) => c.customerId))],
        });
      }
      if (definition.function.name === 'get_customer_detail') {
        store.setContext(sessionId, { month: args.month, lastCustomerIds: args.customerIds });
      }
    },
  }));

  specs.push({
    definition: {
      type: 'function',
      function: {
        name: 'update_plan',
        description: '更新本次复杂调查计划；简单问题无需调用。',
        parameters: {
          type: 'object',
          properties: {
            steps: {
              type: 'array',
              minItems: 1,
              maxItems: 8,
              items: {
                type: 'object',
                properties: {
                  step: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                },
                required: ['step', 'status'],
                additionalProperties: false,
              },
            },
          },
          required: ['steps'],
          additionalProperties: false,
        },
      },
    },
    label: '更新调查计划',
    concurrency: 'exclusive',
    cacheable: false,
    validate: (args) => planSchema.parse(args),
    execute: (args) => {
      state.plan = args.steps as PlanItem[];
      emit('plan_update', { steps: state.plan });

      return { steps: state.plan };
    },
  });
  specs.push({
    definition: {
      type: 'function',
      function: {
        name: 'get_tool_result',
        description: '按artifactId回读本会话工具结果原文，超长结果按offset翻页。',
        parameters: {
          type: 'object',
          properties: {
            artifactId: { type: 'string' },
            offset: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 100, maximum: 8000 },
          },
          required: ['artifactId'],
          additionalProperties: false,
        },
      },
    },
    label: '回读完整工具结果',
    concurrency: 'shared',
    cacheable: true,
    validate: (args) => readSchema.parse(args),
    execute: (args) => {
      const p = readSchema.parse(args),
        row = store.db
          .query<{ result: string }, [string, string]>(
            'SELECT result FROM tool_calls WHERE id=? AND sessionId=? AND result IS NOT NULL',
          )
          .get(p.artifactId, sessionId);

      if (!row) {
        throw new Error('本会话中没有该工具结果');
      }
      const offset = p.offset ?? 0,
        limit = p.limit ?? 4000;

      return {
        artifactId: p.artifactId,
        offset,
        totalChars: row.result.length,
        hasMore: offset + limit < row.result.length,
        text: row.result.slice(offset, offset + limit),
      };
    },
  });

  return specs;
}

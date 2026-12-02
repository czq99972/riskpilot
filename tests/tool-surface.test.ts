import { test, expect } from 'bun:test';
import { openDatabase, Store } from '../server/db';
import { seed } from '../server/seed';
import { ToolRegistry, definitions } from '../server/tools';
import { createToolSpecs } from '../server/harness/tool-registry';
import type { Checkpoint } from '../server/harness/types';

function setup() {
  const db = openDatabase(':memory:');
  seed(db);
  const store = new Store(db),
    session = store.createSession();
  const registry = new ToolRegistry(store, session.id);
  const run = (name: string, args: unknown): any =>
    registry.execute(name, registry.validate(name, args));
  return { db, store, session, registry, run };
}

test('model sees exactly five business tools plus two harness tools; removed names are rejected', () => {
  const { db, store, session, registry } = setup();
  expect(definitions.map((d) => d.function.name)).toEqual([
    'query_anomalies',
    'get_customer_detail',
    'query_work_orders',
    'get_investigation_reference',
    'generate_inspection_drafts',
  ]);
  const state: Checkpoint = {
    version: 1,
    dataset: 'test',
    wire: [],
    output: '',
    plan: [],
    gateAttempts: 0,
    metrics: { turns: 0, tools: 0, retries: 0, inputTokens: 0, outputTokens: 0, startedAt: 0 },
  };
  expect(
    createToolSpecs(store, session.id, state, () => {}).map((s) => s.definition.function.name),
  ).toEqual([...definitions.map((d) => d.function.name), 'update_plan', 'get_tool_result']);
  for (const name of [
    'get_rules',
    'get_customer_evidence',
    'query_investigation',
    'query_risk_scores',
    'get_data_scope',
    'get_customer_timeline',
    'analyze_load_profile',
    'evaluate_inspection_feedback',
  ]) {
    expect(() => registry.validate(name, {})).toThrow('未注册');
  }
  db.close();
});

test('detail returns only requested sections; reference routes preserve data boundaries', () => {
  const { db, run } = setup();
  const risk = run('get_customer_detail', {
    customerIds: ['C2102'],
    month: '2026-10',
    sections: ['risk'],
  });
  expect(Object.keys(risk.customers[0])).toEqual(['customerId', 'risk']);
  expect(risk.customers[0].risk.customers[0].kind).toBe('demo_heuristic');
  const detail = run('get_customer_detail', {
    customerIds: ['C2102'],
    month: '2026-10',
    sections: ['evidence', 'timeline', 'load'],
  });
  expect(detail.customers[0].load.curve.status).toBe('missing');
  expect(detail.customers[0].timeline.customer.id).toBe('C2102');
  expect(detail.customers[0].risk).toBeUndefined();
  expect(run('get_investigation_reference', { kind: 'scope' }).latestMonth).toBe('2026-10');
  expect(
    run('get_investigation_reference', { kind: 'rules', month: '2026-10' }).rules,
  ).toHaveLength(2);
  expect(run('get_investigation_reference', { kind: 'curves' }).total).toBe(3);
  expect(() => run('get_investigation_reference', { kind: 'rules' })).toThrow();
  db.close();
});

test('query keeps aggregate semantics and supports filtered risk ranking', () => {
  const { db, run } = setup();
  const summary = run('query_anomalies', { month: '2026-10', compareMonth: '2026-09' });
  expect(summary.total).toBe(159);
  expect(summary.change).toBe(59);
  expect(summary.customers).toHaveLength(0);
  expect(summary.selectionId).toBeTruthy();
  const rank = run('query_anomalies', {
    month: '2026-10',
    sortBy: 'risk',
    view: 'customers',
    minScoreExclusive: 6,
  });
  expect(rank.customers.every((c: any) => c.score > 6 && c.theme === '疑似临代正')).toBe(true);
  for (let i = 1; i < rank.customers.length; i++) {
    expect(rank.customers[i].score).toBeLessThanOrEqual(rank.customers[i - 1].score);
  }
  const both = run('query_anomalies', { month: '2026-10', bothThemes: true });
  expect(both.uniqueCustomers).toBe(24);
  db.close();
});

test('selection preserves complete cohort across pages and cannot cross sessions or revisions', () => {
  const { db, run, store } = setup();
  const selection = run('query_anomalies', {
    month: '2026-10',
    view: 'customers',
    sortBy: 'risk',
    limit: 1,
  });
  expect(selection.customers).toHaveLength(1);
  const drafts = run('generate_inspection_drafts', {
    selectionId: selection.selectionId,
    minScoreExclusive: 6,
    limit: 50,
  });
  const direct = run('generate_inspection_drafts', {
    month: '2026-10',
    minScoreExclusive: 6,
    limit: 50,
  });
  expect(drafts.total).toBeGreaterThan(1);
  expect(drafts.drafts.map((d: any) => d.customerId)).toEqual(
    direct.drafts.map((d: any) => d.customerId),
  );
  const foreign = new ToolRegistry(store, store.createSession().id);
  expect(() =>
    foreign.execute(
      'generate_inspection_drafts',
      foreign.validate('generate_inspection_drafts', {
        selectionId: selection.selectionId,
        minScoreExclusive: 6,
      }),
    ),
  ).toThrow('本会话');
  expect(() =>
    run('generate_inspection_drafts', {
      selectionId: selection.selectionId,
      region: '甲市',
      minScoreExclusive: 6,
    }),
  ).toThrow('范围');
  db.run("INSERT INTO mock_metadata VALUES('evidence_revision','changed')");
  expect(() =>
    run('generate_inspection_drafts', { selectionId: selection.selectionId, minScoreExclusive: 6 }),
  ).toThrow('版本');
  db.close();
});

test('empty selections stay empty and feedback is an optional work-order section with explicit scope', () => {
  const { db, run } = setup();
  const selection = run('query_anomalies', { month: '2026-10', minScoreExclusive: 10 });
  expect(run('generate_inspection_drafts', { selectionId: selection.selectionId }).total).toBe(0);
  const orders = run('query_work_orders', { month: '2026-10' });
  expect(orders.feedback).toBeUndefined();
  expect(
    run('query_work_orders', { month: '2026-10', includeFeedback: true }).feedback.status,
  ).toBe('insufficient_labels');
  expect(() =>
    run('query_work_orders', { month: '2026-10', customerId: 'C2102', includeFeedback: true }),
  ).toThrow('范围');
  db.close();
});

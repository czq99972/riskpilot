import { test, expect } from 'bun:test';
import { openDatabase, Store } from '../server/db';
import { seed } from '../server/seed';
import { ToolRegistry, definitions } from '../server/business-tools';
import { InvestigationData } from '../server/investigation/data';
import { riskScore } from '../server/investigation/risk';
import { investigationDefinitions } from '../server/investigation/tools';

function setup() {
  const db = openDatabase(':memory:');
  seed(db);
  const store = new Store(db),
    tools = new ToolRegistry(store);
  // Tool payloads are intentionally heterogeneous; assertions below verify each public contract.
  const run = (name: string, args: unknown): any => tools.execute(name, tools.validate(name, args));
  return { db, store, tools, run };
}
function event(db: ReturnType<typeof openDatabase>, overrides: Record<string, string> = {}) {
  const row = {
    id: crypto.randomUUID(),
    orderId: 'EVENT-C2102',
    customerId: 'C2102',
    theme: '疑似临代正',
    occurredAt: '2026-09-20',
    recordedAt: '2026-09-20',
    workflow: 'closed',
    conclusion: 'confirmed',
    reviewStatus: 'approved',
    rectification: 'completed',
    reinspection: 'passed',
    reasonCode: 'residential_supply',
    evidence: '测试审核证据',
    provenance: 'synthetic',
    ...overrides,
  };
  db.run('INSERT INTO inspection_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', Object.values(row));
  return row;
}

test('Q1/2: province and county aggregates reconcile, contributions are not causal', () => {
  const { run, db } = setup();
  const p = run('query_investigation', {
    month: '2026-10',
    compareMonth: '2026-09',
    groupBy: 'region',
    limit: 1,
  });
  expect(p.total).toBe(159);
  expect(p.previous).toBe(100);
  expect(p.change).toBe(59);
  expect(p.groups.reduce((s: number, g: any) => s + g.current, 0)).toBe(159);
  expect(p.customers).toHaveLength(1);
  expect(p.hasMore).toBe(true);
  expect(p.comparable).toBe(false);
  const t = run('query_investigation', {
    month: '2026-10',
    compareMonth: '2026-09',
    groupBy: 'theme',
  });
  expect(t.groups.reduce((s: number, g: any) => s + g.change, 0)).toBe(59);
  expect(
    run('query_investigation', { month: '2026-10', groupBy: 'county' }).groups.length,
  ).toBeGreaterThan(5);
  expect(() => run('query_investigation', { month: '2026-11' })).toThrow();
  expect(run('get_data_scope', {}).latestMonth).toBe('2026-10');
  db.close();
});

test('multiple work orders cannot inflate anomaly counts in original or new tools', () => {
  const { run, db } = setup();
  const before = run('query_anomalies', { region: '乙市', month: '2026-10', view: 'summary' });
  db.run(
    'INSERT INTO work_orders SELECT ?,customerId,theme,status,conclusion,evidence,updatedAt FROM work_orders WHERE customerId=?',
    ['EXTRA', 'C2102'],
  );
  expect(run('query_anomalies', { region: '乙市', month: '2026-10', view: 'summary' }).total).toBe(
    before.total,
  );
  expect(run('query_investigation', { month: '2026-10' }).total).toBe(159);
  db.close();
});

test('Q3: consecutive months break at gaps, unlike repeat count', () => {
  const { run, db } = setup();
  db.run('DELETE FROM anomalies WHERE customerId=?', ['C2102']);
  for (const month of ['2026-08', '2026-10']) {
    db.run('INSERT INTO anomalies VALUES(?,?,?,?,?,?)', [
      crypto.randomUUID(),
      'C2102',
      month,
      '疑似临代正',
      'test',
      'v1',
    ]);
  }
  const result = run('query_investigation', {
    month: '2026-10',
    minConsecutiveMonths: 2,
    limit: 50,
  });
  expect(result.customers.some((c: any) => c.customerId === 'C2102')).toBe(false);
  expect(new InvestigationData(new Store(db)).streak('C2102', '2026-10', '疑似临代正')).toBe(1);
  db.close();
});

test('Q6/18/19: approved conclusions and reasons are independent from legacy status', () => {
  const { run, db } = setup();
  expect(run('query_work_orders', { month: '2026-10', reviewStatus: 'approved' }).total).toBe(0);
  event(db, { conclusion: 'normal', reasonCode: 'continuous_construction' });
  event(db, {
    id: 'future',
    orderId: 'EVENT-C2102',
    occurredAt: '2026-11-01',
    recordedAt: '2026-11-01',
    conclusion: 'confirmed',
  });
  const result = run('query_work_orders', {
    month: '2026-10',
    reviewStatus: 'approved',
    conclusion: 'normal',
  });
  expect(result.total).toBe(1);
  expect(result.reasons).toEqual([{ reason: 'continuous_construction', count: 1 }]);
  const timeline = run('get_customer_timeline', { customerId: 'C2102', month: '2026-10' });
  expect(timeline.latestByOrder[0].conclusion).toBe('normal');
  expect(timeline.events).toHaveLength(1);
  expect(run('query_work_orders', { month: '2026-08', reviewStatus: 'approved' }).total).toBe(0);
  db.close();
});

test('Q7: recurrence requires earlier approved reinspection, not a completed snapshot', () => {
  const { run, db } = setup();
  expect(run('query_investigation', { month: '2026-10', recurrenceOnly: true }).total).toBe(0);
  event(db);
  expect(
    run('query_investigation', { month: '2026-10', recurrenceOnly: true }).customers.map(
      (c: any) => c.customerId,
    ),
  ).toContain('C2102');
  db.run('UPDATE inspection_events SET occurredAt=?,recordedAt=?', ['2026-10-01', '2026-10-01']);
  expect(run('query_investigation', { month: '2026-10', recurrenceOnly: true }).total).toBe(0);
  db.close();
});

test('Q8/9/10/15: scoring is versioned, explainable, ordered and separate from source labels', () => {
  const { run, db } = setup();
  const result = run('query_risk_scores', { month: '2026-10', limit: 50 });
  expect(result.customers.length).toBeGreaterThan(0);
  expect(
    result.customers.every((c: any) => c.kind === 'demo_heuristic' && c.conditions.length === 5),
  ).toBe(true);
  for (let i = 1; i < result.customers.length; i++) {
    expect(result.customers[i].score ?? -1).toBeLessThanOrEqual(
      result.customers[i - 1].score ?? -1,
    );
  }
  const customer = run('query_risk_scores', { customerId: 'C2102', month: '2026-10' }).customers[0];
  expect(customer.activeOrders.length).toBeGreaterThan(0);
  expect(customer.nightBranch.status).toBe('unknown');
  expect(customer.sourceLabelHit).toBe(true);
  expect(customer.ruleRecomputed).toBe(true);
  expect(customer.score).toBe(
    customer.contributions.reduce((s: number, c: any) => s + c.points, 0),
  );
  db.close();
});

test('missing months give unknown scores, and future review does not affect past score', () => {
  const { run, db, store } = setup();
  const baseline = riskScore(new InvestigationData(store), 'C2102', '2026-09').score;
  event(db, { occurredAt: '2026-10-01', recordedAt: '2026-10-01', conclusion: 'normal' });
  expect(riskScore(new InvestigationData(store), 'C2102', '2026-09').score).toBe(baseline);
  db.run('DELETE FROM energy WHERE customerId=? AND month=?', ['C2102', '2026-09']);
  expect(
    run('query_risk_scores', { customerId: 'C2102', month: '2026-10' }).customers[0].score,
  ).toBeNull();
  db.close();
});

test('Q11: strict threshold, deterministic draft identity, existing work order reuse and no dispatch', () => {
  const { run, db } = setup();
  const args = { month: '2026-10', minScoreExclusive: 6, customerIds: ['C2102'] };
  const result = run('generate_inspection_drafts', args);
  expect(result.total).toBe(1);
  expect(result.submitted).toBe(false);
  expect(result.persisted).toBe(false);
  expect(result.drafts[0].action).toBe('attach_to_existing');
  expect(result.drafts[0].checklist.length).toBeGreaterThan(3);
  expect(run('generate_inspection_drafts', args).drafts[0].draftKey).toBe(
    result.drafts[0].draftKey,
  );
  expect(run('generate_inspection_drafts', { ...args, minScoreExclusive: 8 }).total).toBe(0);
  expect(() => run('generate_inspection_drafts', { ...args, customerIds: ['C9999'] })).toThrow();
  db.close();
});

test('Q12/13/14: monthly features, no fabricated customer curves or classifications', () => {
  const { run, db } = setup();
  const result = run('analyze_load_profile', { customerId: 'C2102', month: '2026-10' });
  expect(result.monthly).toHaveLength(3);
  expect(result.monthlySummary.complete).toBe(true);
  expect(result.curve.status).toBe('missing');
  expect(result.classification.label).toBeNull();
  for (let i = 0; i < 96; i++) {
    db.run('INSERT INTO load_readings VALUES(?,?,?,?,?)', [
      'C2102',
      '2026-10-01',
      i,
      1,
      'measured',
    ]);
  }
  db.run('INSERT INTO load_readings VALUES(?,?,?,?,?)', ['C2102', '2026-10-02', 8, 1, 'measured']);
  const curve = run('analyze_load_profile', { customerId: 'C2102', month: '2026-10' }).curve;
  expect(curve.completeDays).toBe(1);
  expect(curve.days[0].night02to05Kwh).toBe(12);
  expect(curve.days[0].nightAverageKw).toBe(4);
  expect(curve.days[0].nightShare).toBe(0.125);
  expect(curve.days[1].nightAverageKw).toBeNull();
  expect(curve.missingOrIncompleteDays).toBe(30);
  db.close();
});

test('Q16: double-theme intersection counts customers and hits separately', () => {
  const { run, db } = setup();
  const result = run('query_investigation', { month: '2026-10', bothThemes: true, limit: 50 });
  expect(result.uniqueCustomers).toBe(24);
  expect(result.total).toBe(48);
  db.close();
});

test('Q17: historical comparison exposes source of score changes', () => {
  const { run, db } = setup();
  event(db, { occurredAt: '2026-09-01', recordedAt: '2026-09-01', conclusion: 'normal' });
  event(db, { occurredAt: '2026-10-01', recordedAt: '2026-10-01', conclusion: 'confirmed' });
  const r = run('get_customer_timeline', {
    customerId: 'C2102',
    month: '2026-10',
    compareMonth: '2026-09',
  });
  expect(r.comparison.delta).toBe(5);
  expect(r.comparison.current.version).toBe(r.comparison.previous.version);
  db.close();
});

test('Q20/21: feedback excludes ambiguous/unreviewed labels and disables label-derived scoring', () => {
  const { run, db } = setup();
  expect(run('evaluate_inspection_feedback', { month: '2026-10' }).status).toBe(
    'insufficient_labels',
  );
  event(db, { occurredAt: '2026-10-01', recordedAt: '2026-10-01' });
  event(db, { orderId: 'unknown', customerId: 'C2103', conclusion: 'insufficient' });
  event(db, { orderId: 'pending', customerId: 'C2104', reviewStatus: 'pending' });
  const result = run('evaluate_inspection_feedback', { month: '2026-10' });
  expect(result.sampleCount).toBe(1);
  expect(result.samples[0].featureMonth).toBe('2026-09');
  expect(result.samples[0].score).toBe(8);
  expect(result.trained).toBe(false);
  expect(result.published).toBe(false);
  db.close();
});

test('tool schemas are strict, required fields exposed, and public registration includes all capabilities', () => {
  const { run, db } = setup();
  for (const tool of investigationDefinitions) {
    expect(definitions.some((d) => d.function.name === tool.function.name)).toBe(true);
  }
  expect(() => run('query_risk_scores', { month: '2026-10', minScoreExclusive: 11 })).toThrow();
  expect(() => run('query_investigation', { month: '2026-10', unknown: true })).toThrow();
  expect(() => run('get_customer_timeline', { customerId: 'C9999', month: '2026-10' })).toThrow();
  db.close();
});

test('evidence import is validated, atomic, idempotent and protects existing records', async () => {
  const { importEvidence } = await import('../server/investigation/import');
  const { store, db } = setup();
  const point = { customerId: 'C2102', day: '2026-10-01', slot: 8, kwh: 1, provenance: 'measured' };
  expect(importEvidence(store, { readings: [point] }).readingsAdded).toBe(1);
  expect(importEvidence(store, { readings: [point] }).readingsAdded).toBe(0);
  expect(() =>
    importEvidence(store, {
      readings: [
        { ...point, slot: 9 },
        { ...point, kwh: 2 },
      ],
    }),
  ).toThrow();
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM load_readings').get()!.n).toBe(1);
  expect(() => importEvidence(store, { readings: [{ ...point, day: '2026-02-30' }] })).toThrow();
  expect(() => importEvidence(store, { readings: [{ ...point, kwh: -1 }] })).toThrow();
  db.close();
});

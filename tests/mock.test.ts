import { test, expect } from 'bun:test';
import { openDatabase, Store } from '../server/db';
import { seed } from '../server/seed';
import { ToolRegistry } from '../server/business-tools';
import reference from '../server/fixtures/reference.json';

const db = openDatabase(':memory:');

seed(db);

const store = new Store(db),
  tools = new ToolRegistry(store);

const count = (table: string) =>
  db.query<{ n: number }, []>('SELECT COUNT(*) n FROM ' + table).get()!.n;

test('dataset sizes, referential integrity and idempotent seeding', () => {
  expect(count('customers')).toBe(200);
  expect(count('energy')).toBe(4800);
  expect(count('reference_orders')).toBe(50);
  expect(count('curve_templates')).toBe(3);
  expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);

  const session = store.createSession();

  seed(db);
  expect(store.session(session.id)).not.toBeNull();
  expect(count('customers')).toBe(200);
});
test('all source quarter totals and October labels are retained exactly', () => {
  reference.anomalies.forEach((source, i) => {
    const id = `C${2001 + i}`;

    const energy = db
      .query<{ n: number }, [string]>(
        "SELECT SUM(kwh) n FROM energy WHERE customerId=? AND month BETWEEN '2026-08' AND '2026-10'",
      )
      .get(id)!.n;

    expect(energy).toBe(source.quarterKwh);

    const rows = db
      .query<{ theme: string }, [string]>(
        "SELECT DISTINCT theme FROM anomalies WHERE customerId=? AND month='2026-10' ORDER BY theme",
      )
      .all(id)
      .map((r) => r.theme);

    expect(rows).toEqual(
      source.themes
        .split('、')
        .map((t) => (t === '临电逾期' ? '合同逾期' : t))
        .sort(),
    );
  });
});
test('closed and non-temporary accounts are excluded; renewal removes later overdue hits', () => {
  const profiles = db
    .query<{ customerId: string; data: string }, []>('SELECT * FROM customer_profiles')
    .all();

  for (const row of profiles) {
    const p = JSON.parse(row.data);

    if (['已销户', '非临时用电'].includes(p.scenario)) {
      expect(
        db
          .query<{ n: number }, [string]>('SELECT COUNT(*) n FROM anomalies WHERE customerId=?')
          .get(row.customerId)!.n,
      ).toBe(0);
    }
    if (p.scenario === '续签后消除逾期') {
      expect(
        db
          .query<{ month: string }, [string]>(
            'SELECT DISTINCT month FROM anomalies WHERE customerId=?',
          )
          .all(row.customerId)
          .map((r) => r.month),
      ).toEqual(['2026-08']);
    }
  }
});
test('aggregation deduplicates replays, reconciles themes/statuses and uses actual population', () => {
  for (const region of ['甲市', '乙市', '丙市', '丁市', '戊市']) {
    const result = tools.execute('query_anomalies', {
      region,
      month: '2026-10',
      compareMonth: '2026-09',
      view: 'summary',
    }) as any;

    expect(result.total).toBe(tools.rows(region, '2026-10').length);
    expect(result.types.reduce((n: number, r: any) => n + r.current, 0)).toBe(result.total);
    expect(result.states.reduce((n: number, r: any) => n + r.count, 0)).toBe(result.total);
    expect(result.screenedPopulation).toBeLessThan(40);
    expect(result.comparable).toBe(false);
  }
});
test('source orders remain unlinked and templates have correct physical units', () => {
  expect(
    db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) n FROM work_orders WHERE customerId IN (SELECT customerId FROM customer_profiles WHERE json_extract(data,'$.source') IS NOT NULL)",
      )
      .get()!.n,
  ).toBe(0);

  for (const row of db.query<{ data: string }, []>('SELECT data FROM curve_templates').all()) {
    const c = JSON.parse(row.data);

    expect(c.points).toHaveLength(96);
    expect(c.points.reduce((n: number, p: any) => n + p.kwh, 0)).toBeCloseTo(c.dayKwh, 3);
    expect(c.night02to05Kwh / 3).toBeCloseTo(c.nightAverageKw, 3);
  }
});
test('historical evidence excludes later work orders and exposes quality flags', () => {
  expect(tools.profile('C2002').qualityFlags.length).toBeGreaterThan(0);

  for (const row of db
    .query<{ customerId: string; updatedAt: string }, []>(
      'SELECT customerId,updatedAt FROM work_orders',
    )
    .all()) {
    const result = tools.execute('get_customer_evidence', {
      customerIds: [row.customerId],
      month: '2026-08',
    }) as any;

    expect(
      result.customers[0].workOrders.every((w: any) => w.updatedAt.slice(0, 7) <= '2026-08'),
    ).toBe(true);
  }
});
test('version migration keeps existing chats', () => {
  const session = store.createSession();

  db.run("UPDATE mock_metadata SET value='old' WHERE key='version'");
  seed(db);
  expect(store.session(session.id)).not.toBeNull();
  expect(count('customers')).toBe(200);
});

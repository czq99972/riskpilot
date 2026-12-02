/** 调查数据访问：统一截至日期、事件版本和连续命中口径。 */
import { Store } from '../db';

export const monthEnd = (month: string) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0))
    .toISOString()
    .slice(0, 10);
export const shiftMonth = (month: string, n: number) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1 + n, 1))
    .toISOString()
    .slice(0, 7);
export const themes = ['合同逾期', '疑似临代正'] as const;
export interface Customer {
  id: string;
  name: string;
  region: string;
  county: string;
  capacity: number;
  contractStart: string;
  contractEnd: string;
  purpose: string;
}
export interface Profile {
  energizedAt: string;
  accountStatus: string;
  electricityType: string;
  closedAt?: string;
  renewal?: { effectiveAt: string; contractEnd: string };
  qualityFlags: string[];
  provenance: string;
}
export interface Inspection {
  id: string;
  orderId: string;
  customerId: string;
  theme: string;
  occurredAt: string;
  recordedAt: string;
  workflow: string;
  conclusion: string;
  reviewStatus: string;
  rectification: string;
  reinspection: string;
  reasonCode: string | null;
  evidence: string;
  provenance: string;
}
export interface LegacyOrder {
  id: string;
  customerId: string;
  theme: string;
  status: string;
  conclusion: string;
  evidence: string;
  updatedAt: string;
}

export class InvestigationData {
  constructor(readonly store: Store) {}
  customer(id: string): Customer {
    const row = this.store.db
      .query<Customer, [string]>('SELECT * FROM customers WHERE id=?')
      .get(id);
    if (!row) {
      throw new Error('客户不存在：' + id);
    }
    return row;
  }
  customers(region: string): Customer[] {
    return this.store.db
      .query<Customer, [string, string]>(
        "SELECT * FROM customers WHERE (?='全省' OR region=?) ORDER BY id",
      )
      .all(region, region);
  }
  profile(id: string): Profile {
    const row = this.store.db
      .query<{ data: string }, [string]>('SELECT data FROM customer_profiles WHERE customerId=?')
      .get(id);
    if (!row) {
      throw new Error('客户档案缺失：' + id);
    }
    return JSON.parse(row.data);
  }
  hits(id: string, month: string) {
    return this.store.db
      .query<{ month: string; theme: string; ruleVersion: string }, [string, string]>(
        'SELECT DISTINCT month,theme,ruleVersion FROM anomalies WHERE customerId=? AND month<=? ORDER BY month,theme',
      )
      .all(id, month);
  }
  events(id: string, month: string): Inspection[] {
    const cutoff = monthEnd(month) + 'T23:59:59.999+08:00';
    return this.store.db
      .query<Inspection, [string, string, string]>(
        'SELECT * FROM inspection_events WHERE customerId=? AND julianday(occurredAt)<=julianday(?) AND julianday(recordedAt)<=julianday(?) ORDER BY julianday(occurredAt),julianday(recordedAt),rowid',
      )
      .all(id, cutoff, cutoff);
  }
  latestEvents(id: string, month: string) {
    const latest = new Map<string, Inspection>();
    for (const event of this.events(id, month)) {
      latest.set(event.orderId, event);
    }
    return [...latest.values()];
  }
  orders(id: string, month: string) {
    return this.store.db
      .query<LegacyOrder, [string, string]>(
        'SELECT * FROM work_orders WHERE customerId=? AND substr(updatedAt,1,7)<=? ORDER BY updatedAt DESC,id DESC',
      )
      .all(id, month);
  }
  activeOrders(id: string, month: string, theme?: string) {
    const events = this.latestEvents(id, month).filter((e) => !theme || e.theme === theme);
    const known = new Set(events.map((e) => e.orderId));
    return [
      ...events
        .filter((e) => !['closed', 'cancelled'].includes(e.workflow))
        .map((e) => ({ id: e.orderId, status: e.workflow, source: 'event' })),
      ...this.orders(id, month)
        .filter(
          (o) =>
            (!theme || o.theme === theme) &&
            !known.has(o.id) &&
            ['待核查', '核查中', '整改中'].includes(o.status),
        )
        .map((o) => ({ id: o.id, status: o.status, source: 'legacy_snapshot' })),
    ];
  }
  energy(id: string, month: string, count = 3) {
    return this.store.db
      .query<{ month: string; kwh: number }, [string, string, string]>(
        'SELECT month,kwh FROM energy WHERE customerId=? AND month>=? AND month<=? ORDER BY month',
      )
      .all(id, shiftMonth(month, 1 - count), month);
  }
  streak(id: string, month: string, theme: string) {
    const hitMonths = new Set(
      this.hits(id, month)
        .filter((h) => h.theme === theme)
        .map((h) => h.month),
    );
    let count = 0;
    for (let m = month; hitMonths.has(m); m = shiftMonth(m, -1)) {
      count++;
    }
    return count;
  }
  recurrence(id: string, month: string, theme: string) {
    // 只有有明确复检通过事件，才认定“整改后再次命中”；月内先后无法定位时不推断。
    const passed = this.events(id, month).filter(
      (e) => e.theme === theme && e.reviewStatus === 'approved' && e.reinspection === 'passed',
    );
    const last = passed.at(-1);
    const hit = this.hits(id, month).some((h) => h.month === month && h.theme === theme);
    return {
      confirmed: !!last && hit && last.occurredAt.slice(0, 7) < month,
      lastPassed: last ?? null,
      sameMonthUncertain: !!last && hit && last.occurredAt.slice(0, 7) === month,
    };
  }
}

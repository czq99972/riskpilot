/** 受校验的本地证据导入；调用者提供真实来源，禁止用模板自动填补客户曲线。 */
import { z } from 'zod';
import type { Store } from '../db';

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(s + 'T00:00:00Z');
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, '日期不存在');
const timestamp = z.union([day, z.string().datetime({ offset: true })]);
const id = z.string().trim().min(1).max(150);
const customerId = z.string().regex(/^C\d{4}$/);
const provenance = z.enum(['measured', 'synthetic']);
const eventSchema = z
  .object({
    id,
    orderId: id,
    customerId,
    theme: z.enum(['合同逾期', '疑似临代正']),
    occurredAt: timestamp,
    recordedAt: timestamp,
    workflow: z.enum([
      'pending',
      'investigating',
      'awaiting_review',
      'rectifying',
      'closed',
      'cancelled',
    ]),
    conclusion: z.enum(['confirmed', 'normal', 'insufficient', 'unknown']),
    reviewStatus: z.enum(['pending', 'approved', 'rejected']),
    rectification: z.enum(['not_required', 'pending', 'in_progress', 'completed', 'unknown']),
    reinspection: z.enum(['pending', 'passed', 'failed', 'unknown']),
    reasonCode: z.string().max(150).nullable(),
    evidence: z.string().trim().min(1).max(10000),
    provenance,
  })
  .strict()
  .refine((e) => Date.parse(e.recordedAt) >= Date.parse(e.occurredAt), '记录时间不能早于事件时间');
const readingSchema = z
  .object({
    customerId,
    day,
    slot: z.number().int().min(0).max(95),
    kwh: z.number().finite().min(0),
    provenance,
  })
  .strict();
const payloadSchema = z
  .object({
    events: z.array(eventSchema).max(10000).default([]),
    readings: z.array(readingSchema).max(300000).default([]),
  })
  .strict();

export function importEvidence(store: Store, input: unknown) {
  const payload = payloadSchema.parse(input),
    db = store.db;
  return db.transaction(() => {
    if (
      db.query<{ n: number }, []>("SELECT COUNT(*) n FROM runs WHERE status='running'").get()!.n > 0
    ) {
      throw new Error('请先停止运行中的调查再导入证据');
    }
    let eventsAdded = 0,
      readingsAdded = 0;
    for (const e of payload.events) {
      const existing = db
        .query<Record<string, unknown>, [string]>('SELECT * FROM inspection_events WHERE id=?')
        .get(e.id);
      if (existing) {
        if (Object.entries(e).some(([k, v]) => existing[k] !== v)) {
          throw new Error('事件ID已存在且内容不同；使用新的更正事件ID：' + e.id);
        }
        continue;
      }
      const owner = db
        .query<{ customerId: string; theme: string }, [string]>(
          'SELECT customerId,theme FROM inspection_events WHERE orderId=? LIMIT 1',
        )
        .get(e.orderId);
      const legacy = db
        .query<{ customerId: string; theme: string }, [string]>(
          'SELECT customerId,theme FROM work_orders WHERE id=?',
        )
        .get(e.orderId);
      if (
        [owner, legacy].some((o) => o && (o.customerId !== e.customerId || o.theme !== e.theme))
      ) {
        throw new Error('工单关联客户或主题冲突：' + e.orderId);
      }
      db.run('INSERT INTO inspection_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
        e.id,
        e.orderId,
        e.customerId,
        e.theme,
        e.occurredAt,
        e.recordedAt,
        e.workflow,
        e.conclusion,
        e.reviewStatus,
        e.rectification,
        e.reinspection,
        e.reasonCode,
        e.evidence,
        e.provenance,
      ]);
      eventsAdded++;
    }
    for (const r of payload.readings) {
      const existing = db
        .query<{ kwh: number; provenance: string }, [string, string, number]>(
          'SELECT kwh,provenance FROM load_readings WHERE customerId=? AND day=? AND slot=?',
        )
        .get(r.customerId, r.day, r.slot);
      if (existing) {
        if (existing.kwh !== r.kwh || existing.provenance !== r.provenance) {
          throw new Error('分时点已存在且内容不同：' + r.customerId + '/' + r.day + '/' + r.slot);
        }
        continue;
      }
      db.run('INSERT INTO load_readings VALUES(?,?,?,?,?)', [
        r.customerId,
        r.day,
        r.slot,
        r.kwh,
        r.provenance,
      ]);
      readingsAdded++;
    }
    if (eventsAdded || readingsAdded) {
      db.run(
        "INSERT INTO mock_metadata(key,value) VALUES('evidence_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [crypto.randomUUID()],
      );
    }
    return { eventsAdded, readingsAdded };
  })();
}

/** 数据存储层：管理 SQLite 表结构、会话记录、工具结果和运行事件。 */

import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  Detail,
  Session,
  Message,
  Run,
  ToolCall,
  ChatMessage,
  StreamEvent,
} from '../shared/types';

export function openDatabase(path = process.env.DB_PATH || 'data/riskpilot.sqlite') {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path, { create: true });

  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

  return db;
}

export class Store {
  constructor(readonly db: Database) {}

  recover() {
    this.db.exec(
      `UPDATE runs SET status='interrupted',error='本地服务重启，本次运行已中断，可重新尝试。' WHERE status='running';
       UPDATE messages SET status='interrupted' WHERE status='streaming';
       UPDATE tool_calls SET status='cancelled' WHERE status='running';`,
    );
  }

  sessions() {
    return this.db
      .query<Session, []>(
        'SELECT id,title,createdAt,updatedAt FROM sessions ORDER BY updatedAt DESC',
      )
      .all();
  }

  session(id: string) {
    return this.db
      .query<Session, [string]>('SELECT id,title,createdAt,updatedAt FROM sessions WHERE id=?')
      .get(id);
  }

  createSession() {
    const id = crypto.randomUUID(),
      now = new Date().toISOString();

    this.db.run('INSERT INTO sessions(id,title,createdAt,updatedAt) VALUES(?,?,?,?)', [
      id,
      '新的调查',
      now,
      now,
    ]);

    return this.session(id)!;
  }

  rename(id: string, title: string) {
    this.db.run('UPDATE sessions SET title=?,updatedAt=? WHERE id=?', [
      title,
      new Date().toISOString(),
      id,
    ]);
  }

  delete(id: string) {
    this.db.run('DELETE FROM sessions WHERE id=?', [id]);
  }

  detail(id: string): Detail | null {
    const session = this.session(id);

    if (!session) {
      return null;
    }
    const tools = this.db
      .query<Omit<ToolCall, 'args' | 'result'> & { args: string; result: string | null }, [string]>(
        'SELECT * FROM tool_calls WHERE sessionId=? ORDER BY rowid',
      )
      .all(id)
      .map((t) => ({
        ...t,
        args: JSON.parse(t.args),
        result: t.result ? JSON.parse(t.result) : null,
      }));

    const cursor = this.db
      .query<{ seq: number }, [string]>(
        'SELECT COALESCE(MAX(e.seq),0) seq FROM events e JOIN runs r ON r.id=e.runId WHERE r.sessionId=?',
      )
      .get(id)!.seq;

    const harness = Object.fromEntries(
      this.db
        .query<{ runId: string; state: string }, [string]>(
          'SELECT c.runId,c.state FROM harness_checkpoints c JOIN runs r ON r.id=c.runId WHERE r.sessionId=?',
        )
        .all(id)
        .map((row) => {
          const state = JSON.parse(row.state);

          return [row.runId, { plan: state.plan, metrics: state.metrics }];
        }),
    );

    const queue = this.db
      .query<{ id: string; kind: string; content: string; status: string }, [string]>(
        "SELECT id,kind,content,status FROM agent_queue WHERE sessionId=? AND status='pending' ORDER BY rowid",
      )
      .all(id);

    return {
      session,
      eventCursor: cursor,
      harness,
      queue,
      messages: this.db
        .query<Message, [string]>('SELECT * FROM messages WHERE sessionId=? ORDER BY rowid')
        .all(id),
      tools,
      runs: this.db
        .query<Run, [string]>(
          'SELECT id,sessionId,status,error,createdAt FROM runs WHERE sessionId=? ORDER BY rowid',
        )
        .all(id),
    };
  }

  run(id: string) {
    return this.db
      .query<Run, [string]>('SELECT id,sessionId,status,error,createdAt FROM runs WHERE id=?')
      .get(id);
  }

  emit(runId: string, type: string, data: unknown) {
    this.db.run('INSERT INTO events(runId,type,data) VALUES(?,?,?)', [
      runId,
      type,
      JSON.stringify(data),
    ]);
  }

  events(id: string, after: number): StreamEvent[] {
    return this.db
      .query<{ seq: number; type: string; data: string }, [string, number]>(
        'SELECT seq,type,data FROM events WHERE runId=? AND seq>? ORDER BY seq LIMIT 250',
      )
      .all(id, after)
      .map((e) => ({ ...e, data: JSON.parse(e.data) }));
  }

  context(id: string): Record<string, unknown> {
    const row = this.db
      .query<{ context: string }, [string]>('SELECT context FROM sessions WHERE id=?')
      .get(id);

    return row ? JSON.parse(row.context) : {};
  }

  setContext(id: string, patch: Record<string, unknown>) {
    this.db.run('UPDATE sessions SET context=? WHERE id=?', [
      JSON.stringify({ ...this.context(id), ...patch }),
      id,
    ]);
  }

  historyGroups(id: string, excludeRunId: string): ChatMessage[][] {
    return this.db
      .query<{ wire: string }, [string, string]>(
        'SELECT wire FROM runs WHERE sessionId=? AND id!=? ORDER BY rowid',
      )
      .all(id, excludeRunId)
      .map((row) => JSON.parse(row.wire));
  }

  history(id: string): ChatMessage[] {
    const rows = this.db
      .query<{ wire: string }, [string]>(
        'SELECT wire FROM runs WHERE sessionId=? ORDER BY rowid DESC',
      )
      .all(id);

    const selected: ChatMessage[][] = [];

    let length = 0;

    for (const row of rows) {
      if (length + row.wire.length > 70000) {
        break;
      }
      selected.unshift(JSON.parse(row.wire));
      length += row.wire.length;
    }

    return selected.flat();
  }
}

/** 会话调度层：保证同一会话只有一个运行，处理停止、补充指令、追问排队和恢复。 */

import type { Provider } from '../../shared/types';
import { Store } from '../db';
import { AgentHarness } from './runtime';
import type { HarnessConfig, HarnessHooks } from './types';
import { checkpointDataset } from '../seed';

export class AgentService {
  readonly active = new Map<string, { runId: string; controller: AbortController }>();

  readonly harness: AgentHarness;

  constructor(
    readonly store: Store,
    readonly provider: Provider,
    config: Partial<HarnessConfig> = {},
    hooks: HarnessHooks = {},
  ) {
    this.harness = new AgentHarness(store, provider, config, hooks);
  }

  /** 创建一轮调查及对应消息，并异步启动执行器。 */
  start(sessionId: string, prompt: string) {
    if (!this.store.session(sessionId)) {
      throw new Error('对话不存在');
    }
    if (this.active.has(sessionId)) {
      throw new Error('本对话正在运行，请补充指令或排队。');
    }
    const runId = crypto.randomUUID(),
      userId = crypto.randomUUID(),
      messageId = crypto.randomUUID(),
      now = new Date().toISOString();

    this.store.db.transaction(() => {
      this.store.db.run('INSERT INTO runs(id,sessionId,status,createdAt) VALUES(?,?,?,?)', [
        runId,
        sessionId,
        'running',
        now,
      ]);
      this.store.db.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)', [
        userId,
        sessionId,
        runId,
        'user',
        prompt,
        'completed',
        now,
      ]);
      this.store.db.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)', [
        messageId,
        sessionId,
        runId,
        'assistant',
        '',
        'streaming',
        now,
      ]);

      const session = this.store.session(sessionId)!;

      this.store.rename(
        sessionId,
        session.title === '新的调查' ? prompt.slice(0, 26) : session.title,
      );
    })();
    this.launch(sessionId, runId, messageId, prompt);

    return { runId };
  }

  /** 登记运行中的控制器；成功结束后才自动消费下一条追问。 */
  launch(sessionId: string, runId: string, messageId: string, prompt: string, resume = false) {
    const controller = new AbortController();

    this.active.set(sessionId, { runId, controller });
    void this.harness
      .run(sessionId, runId, messageId, prompt, controller, resume)
      .catch((error) => {
        this.store.db.run("UPDATE runs SET status='failed',error=? WHERE id=?", [
          error instanceof Error ? error.message : '运行失败',
          runId,
        ]);
        this.store.db.run("UPDATE messages SET status='failed' WHERE id=?", [messageId]);
        this.store.emit(runId, 'run_end', { status: 'failed' });

        return 'failed';
      })
      .then((status) => {
        this.active.delete(sessionId);

        if (status === 'completed') {
          const next = this.store.db
            .query<{ id: string; content: string }, [string]>(
              "SELECT id,content FROM agent_queue WHERE sessionId=? AND kind='follow_up' AND status='pending' ORDER BY rowid LIMIT 1",
            )
            .get(sessionId);

          if (next) {
            this.store.db.transaction(() => {
              this.store.db.run("UPDATE agent_queue SET status='delivered' WHERE id=?", [next.id]);
              this.start(sessionId, next.content);
            })();
          }
        }
      });
  }

  /** 通过取消信号停止当前运行，保留已提交的检查点。 */
  stop(sessionId: string) {
    this.active.get(sessionId)?.controller.abort(new Error('用户已停止本次生成。'));
  }

  /** 补充指令在当前轮次边界交付，追问在本轮完成后另起运行。 */
  enqueue(sessionId: string, content: string, kind: 'steering' | 'follow_up') {
    const active = this.active.get(sessionId);

    if (!active) {
      throw new Error('当前没有运行中的调查，请直接发送问题。');
    }
    const n = this.store.db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) n FROM agent_queue WHERE sessionId=? AND status='pending'",
      )
      .get(sessionId)!.n;

    if (n >= 10) {
      throw new Error('队列最多保留10条消息');
    }
    const id = crypto.randomUUID();

    this.store.db.run(
      'INSERT INTO agent_queue(id,sessionId,runId,kind,content,createdAt) VALUES(?,?,?,?,?,?)',
      [id, sessionId, active.runId, kind, content, new Date().toISOString()],
    );
    this.store.emit(active.runId, 'queue_update', { id, kind, content });

    return { id, runId: active.runId };
  }

  /** 撤销尚未交付的队列消息。 */
  cancelQueued(sessionId: string, id: string) {
    this.store.db.run(
      "UPDATE agent_queue SET status='cancelled' WHERE id=? AND sessionId=? AND status='pending'",
      [id, sessionId],
    );
  }

  /** 校验归属、数据版本和剩余额度后，从检查点继续执行。 */
  resume(sessionId: string, runId: string) {
    if (this.active.has(sessionId)) {
      throw new Error('请先等待当前调查结束');
    }
    const run = this.store.run(runId);

    if (
      !run ||
      run.sessionId !== sessionId ||
      !['failed', 'cancelled', 'interrupted'].includes(run.status)
    ) {
      throw new Error('该运行不可恢复');
    }
    const checkpoint = this.harness.checkpoint(runId);

    if (!checkpoint || checkpoint.dataset !== checkpointDataset(this.store.db)) {
      throw new Error('没有兼容的检查点，请重新发送问题');
    }
    if (
      checkpoint.metrics.turns >= this.harness.config.maxTurns ||
      checkpoint.metrics.tools >= this.harness.config.maxTools ||
      checkpoint.gateAttempts > 2
    ) {
      throw new Error('该运行已用尽预算，请新建调查');
    }
    const message = this.store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM messages WHERE runId=? AND role='assistant' ORDER BY rowid LIMIT 1",
      )
      .get(runId)!;

    this.store.db.run("UPDATE runs SET status='running',error=NULL WHERE id=?", [runId]);
    this.store.db.run("UPDATE messages SET status='streaming' WHERE id=?", [message.id]);
    this.launch(sessionId, runId, message.id, '', true);

    return { runId };
  }
}

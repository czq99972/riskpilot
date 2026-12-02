import { Store } from '../db';
import type { Checkpoint, Emit } from './types';

/** 管理运行状态的持久化：流式文本即时展示，只有完整轮次结束后才写入可恢复检查点。 */
export function createRunState(
  store: Store,
  sessionId: string,
  runId: string,
  messageId: string,
  state: Checkpoint,
  emit: Emit,
) {
  let output = state.output;

  let finalStatus = 'failed';

  // 同一事务保存检查点和模型消息，避免恢复时读取到不一致的状态。
  const save = () => {
    store.db.transaction(() => {
      store.db.run('INSERT OR REPLACE INTO harness_checkpoints VALUES(?,?,?)', [
        runId,
        JSON.stringify(state),
        new Date().toISOString(),
      ]);
      store.db.run('UPDATE runs SET wire=? WHERE id=?', [JSON.stringify(state.wire), runId]);
    })();
  };

  const append = (text: string) => {
    output += text;
    store.db.run('UPDATE messages SET content=? WHERE id=?', [output, messageId]);
    emit('message_update', { messageId, content: output });
  };

  const replace = (content: string) => {
    output = content;
    store.db.run('UPDATE messages SET content=? WHERE id=?', [content, messageId]);
    emit('message_replace', { messageId, content });
  };

  // 在模型轮次之间接收补充指令；入队状态与用户消息必须一起提交。
  const drainSteering = () => {
    const rows = store.db
      .query<{ id: string; content: string }, [string]>(
        "SELECT id,content FROM agent_queue WHERE runId=? AND kind='steering' AND status='pending' ORDER BY rowid",
      )
      .all(runId);

    if (!rows.length) {
      return false;
    }
    store.db.transaction(() => {
      for (const row of rows) {
        state.wire.push({ role: 'user', content: row.content });
        store.db.run("UPDATE agent_queue SET status='delivered' WHERE id=?", [row.id]);
        store.db.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)', [
          row.id,
          sessionId,
          runId,
          'user',
          row.content,
          'completed',
          new Date().toISOString(),
        ]);
      }

      state.output = output;
      save();
    })();
    emit('steering_delivered', { ids: rows.map((r) => r.id) });

    return true;
  };

  // 同步运行、消息和结束事件，让前端与数据库看到相同的终态。
  const finish = (status: string, error: string | null) => {
    store.db.transaction(() => {
      store.db.run('UPDATE runs SET status=?,error=? WHERE id=?', [status, error, runId]);
      store.db.run('UPDATE messages SET status=? WHERE id=?', [status, messageId]);
      emit('run_end', { status, error, metrics: state.metrics });
    })();
    finalStatus = status;
  };

  return {
    save,
    append,
    replace,
    drainSteering,
    finish,
    get output() {
      return output;
    },
    get status() {
      return finalStatus;
    },
  };
}

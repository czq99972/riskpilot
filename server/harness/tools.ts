/** 工具调度层：负责参数验证、并发限制、重复查询缓存、结果持久化和回传限长。 */

import type { ChatMessage, ChatToolCall } from '../../shared/types';
import { Store } from '../db';
import type { Emit, HarnessConfig, HarnessHooks, Metrics, ToolSpec } from './types';
import { bounded } from './retry';
import { summarizeResult } from './result-summary';

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
};

export const fingerprint = (name: string, args: unknown) => name + ':' + canonical(args);

export function modelResult(id: string, result: unknown, limit: number) {
  const text = JSON.stringify(result);
  const full = JSON.stringify({ artifactId: id, data: result });
  if (full.length <= limit) {
    return full;
  }
  const summary = summarizeResult(result, Math.min(2400, Math.floor(limit / 3)));
  const envelope = {
    artifactId: id,
    truncated: true,
    totalChars: text.length,
    summary,
    note: '摘要只含保留字段；preview不是完整JSON。未显示事实用get_tool_result回读，建议limit不超过2000。',
  };
  const encode = (length: number) =>
    JSON.stringify({ ...envelope, preview: text.slice(0, length) });
  if (encode(0).length > limit) {
    const minimal = JSON.stringify({ artifactId: id, truncated: true, totalChars: text.length });
    if (minimal.length > limit) {
      throw new Error('工具结果字符预算不足以容纳原文引用');
    }
    return minimal;
  }
  // 按序列化后的长度限制，计入引号、换行转义和包装，而非只截原字符串。
  let low = 0,
    high = Math.min(text.length, limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encode(mid).length <= limit) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return encode(low);
}

export class ToolScheduler {
  constructor(
    readonly store: Store,
    readonly specs: ToolSpec[],
    readonly config: HarnessConfig,
    readonly hooks: HarnessHooks = {},
  ) {}

  async batch(
    calls: ChatToolCall[],
    sessionId: string,
    runId: string,
    signal: AbortSignal,
    metrics: Metrics,
    emit: Emit,
  ): Promise<ChatMessage[]> {
    if (
      calls.length > this.config.maxToolsPerTurn ||
      metrics.tools + calls.length > this.config.maxTools
    ) {
      throw new Error('工具调用预算已用尽。');
    }
    if (new Set(calls.map((c) => c.id)).size !== calls.length || calls.some((c) => !c.id)) {
      throw new Error('模型返回重复或空工具调用编号。');
    }
    const results: ChatMessage[] = new Array(calls.length);

    const execute = async (call: ChatToolCall, index: number) => {
      const id = crypto.randomUUID(),
        started = Date.now();

      const spec = this.specs.find((s) => s.definition.function.name === call.function.name);

      let args: Record<string, unknown> = {},
        result: unknown,
        status = 'completed',
        cached = false;

      metrics.tools++;
      this.store.db.run(
        'INSERT INTO tool_calls(id,sessionId,runId,name,label,args,result,status,createdAt) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          id,
          sessionId,
          runId,
          call.function.name,
          spec?.label ?? call.function.name,
          '{}',
          null,
          'running',
          new Date().toISOString(),
        ],
      );

      try {
        signal.throwIfAborted();

        if (!spec) {
          throw new Error('未注册工具：' + call.function.name);
        }
        args = spec.validate(JSON.parse(call.function.arguments));
        this.store.db.run('UPDATE tool_calls SET args=? WHERE id=?', [JSON.stringify(args), id]);
        emit('tool_start', { id, name: call.function.name, label: spec.label, args });

        const context = { runId, sessionId, call, args, signal };

        result = await bounded(
          async (child) => {
            const gate = await this.hooks.beforeTool?.({ ...context, signal: child });

            child.throwIfAborted();

            if (gate?.block) {
              throw new Error(gate.block);
            }
            if (spec.cacheable) {
              const previous = this.store.db
                .query<{ args: string; result: string }, [string, string]>(
                  "SELECT args,result FROM tool_calls WHERE runId=? AND name=? AND status='completed' ORDER BY rowid DESC",
                )
                .all(runId, call.function.name)
                .find(
                  (row) =>
                    fingerprint(call.function.name, JSON.parse(row.args)) ===
                    fingerprint(call.function.name, args),
                );

              if (previous) {
                cached = true;

                return JSON.parse(previous.result);
              }
            }

            const value = await spec.execute(args, child);

            child.throwIfAborted();
            await this.hooks.afterTool?.({ ...context, signal: child }, value);
            child.throwIfAborted();

            return value;
          },
          signal,
          this.config.toolTimeoutMs,
        );
        signal.throwIfAborted();
        spec.commit?.(args, result);
      } catch (error) {
        status = signal.aborted ? 'cancelled' : 'failed';
        result = { error: error instanceof Error ? error.message : '工具执行失败' };
      }

      this.store.db.run('UPDATE tool_calls SET result=?,status=? WHERE id=?', [
        JSON.stringify(result),
        status,
        id,
      ]);

      // 即使参数校验失败，也发送配对的开始和结束事件，保证前端能展示失败记录。
      if (!Object.keys(args).length) {
        emit('tool_start', {
          id,
          name: call.function.name,
          label: spec?.label ?? call.function.name,
          args,
        });
      }
      emit('tool_end', { id, status, result, cached, durationMs: Date.now() - started });
      results[index] = {
        role: 'tool',
        tool_call_id: call.id,
        content: modelResult(id, result, this.config.maxResultChars),
      };
    };

    // 共享只读工具可以并发；会修改会话上下文的独占工具必须等待前序任务结束。
    let group: Promise<void>[] = [];

    for (let i = 0; i < calls.length; i++) {
      const spec = this.specs.find((s) => s.definition.function.name === calls[i].function.name);

      if (spec?.concurrency === 'shared') {
        group.push(execute(calls[i], i));

        if (group.length >= this.config.parallelism) {
          await Promise.all(group);
          group = [];
        }
      } else {
        await Promise.all(group);
        group = [];
        await execute(calls[i], i);
      }
    }

    await Promise.all(group);

    return results;
  }
}

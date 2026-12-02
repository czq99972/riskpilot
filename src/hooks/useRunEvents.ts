/** 运行事件订阅：接收 SSE 增量事件，批量更新文本，并在运行结束后同步会话。 */

import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { Detail, ToolCall } from '../../shared/types';
import { api } from '../lib/api';

interface RunEventsOptions {
  id: string | null;
  activeRunId: string | undefined;
  detail: Detail | null;
  setDetail: Dispatch<SetStateAction<Detail | null>>;
  setActivity: Dispatch<SetStateAction<string>>;
  report: (error: unknown) => void;
  refreshSessions: () => Promise<void>;
}

/** 管理当前运行的 SSE 连接，通过动画帧合并文本更新，减少频繁渲染。 */
export function useRunEvents({
  id,
  activeRunId,
  detail,
  setDetail,
  setActivity,
  report,
  refreshSessions,
}: RunEventsOptions) {
  useEffect(() => {
    if (!id || !activeRunId) {
      return;
    }
    let disposed = false;

    let frame = 0;

    const pending = new Map<string, string>();

    const source = new EventSource(
      `/api/runs/${activeRunId}/events?after=${detail?.eventCursor ?? 0}`,
    );

    const flush = () => {
      frame = 0;

      const updates = new Map(pending);

      pending.clear();
      setDetail((current) =>
        current?.session.id === id
          ? {
              ...current,
              messages: current.messages.map((message) => {
                const content = updates.get(message.id);

                // 增量更新和检查点回退都使用事件携带的最新全文。
                return content !== undefined ? { ...message, content } : message;
              }),
            }
          : current,
      );
    };

    source.addEventListener('message_update', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as {
        messageId: string;
        content: string;
      };

      pending.set(data.messageId, data.content);

      if (!frame) {
        frame = requestAnimationFrame(flush);
      }
    });
    source.addEventListener('message_replace', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as {
        messageId: string;
        content: string;
      };

      pending.set(data.messageId, data.content);

      if (!frame) {
        frame = requestAnimationFrame(flush);
      }
    });
    source.addEventListener('retry', (event) => {
      const data = JSON.parse((event as MessageEvent).data);

      setActivity(`模型连接重试 ${data.attempt} · 等待 ${Math.ceil(data.waitMs / 1000)} 秒`);
    });
    source.addEventListener('turn_start', (event) => {
      const data = JSON.parse((event as MessageEvent).data);

      setActivity(`调查进行中 · 第 ${data.turn} 轮`);
    });
    source.addEventListener('context_prepared', (event) => {
      const data = JSON.parse((event as MessageEvent).data);

      if (data.omittedRuns || data.prunedResults) {
        setActivity(
          data.prunedResults
            ? `已自动压缩 ${data.prunedResults} 条工具结果，完整原文可回查`
            : '已移出较早对话，原始记录仍保留',
        );
      }
    });
    source.addEventListener('finalize_blocked', () => setActivity('正在补充查询证据'));
    source.addEventListener('plan_update', (event) => {
      const data = JSON.parse((event as MessageEvent).data);

      setDetail((current) =>
        current?.session.id === id
          ? {
              ...current,
              harness: {
                ...current.harness,
                [activeRunId]: {
                  metrics: current.harness?.[activeRunId]?.metrics ?? {},
                  plan: data.steps,
                },
              },
            }
          : current,
      );
    });
    source.addEventListener('steering_delivered', () => {
      setActivity('已接收补充指令');
      api<Detail>(`/api/sessions/${id}`)
        .then((data) => {
          if (!disposed) {
            setDetail(data);
          }
        })
        .catch(report);
    });
    source.addEventListener('tool_start', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as Pick<
        ToolCall,
        'id' | 'name' | 'label' | 'args'
      >;

      setDetail((current) =>
        current?.session.id === id && !current.tools.some((tool) => tool.id === data.id)
          ? {
              ...current,
              tools: [
                ...current.tools,
                {
                  ...data,
                  sessionId: id,
                  runId: activeRunId,
                  result: null,
                  status: 'running',
                  createdAt: new Date().toISOString(),
                },
              ],
            }
          : current,
      );
    });
    source.addEventListener('tool_end', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as Pick<
        ToolCall,
        'id' | 'status' | 'result'
      >;

      setDetail((current) =>
        current?.session.id === id
          ? {
              ...current,
              tools: current.tools.map((tool) =>
                tool.id === data.id ? { ...tool, ...data } : tool,
              ),
            }
          : current,
      );
    });
    // 重新读取终态，覆盖取消、失败以及服务重启后的中断状态。
    source.addEventListener('settled', () => {
      source.close();
      setActivity('');

      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }

      pending.clear();
      api<Detail>(`/api/sessions/${id}`)
        .then((data) => {
          if (!disposed) {
            setDetail(data);
          }
        })
        .catch((e) => {
          if (!disposed) {
            report(e);
          }
        });
      refreshSessions().catch((e) => {
        if (!disposed) {
          report(e);
        }
      });
    });

    // EventSource 自动重连，并携带 Last-Event-ID 从上次事件继续读取。
    return () => {
      disposed = true;
      source.close();

      if (frame) {
        cancelAnimationFrame(frame);
      }
    };
  }, [id, activeRunId]);
}

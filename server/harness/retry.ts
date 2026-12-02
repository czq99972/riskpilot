/** 执行保护：传播取消信号、限制单次调用时间，并对暂时性模型错误进行退避重试。 */

import type { ChatMessage, ModelTurn, Provider, ToolDefinition } from '../../shared/types';
import type { Emit, HarnessConfig, Metrics } from './types';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs = 0,
    readonly transient = false,
  ) {
    super(message);
  }
}

export function retryable(error: unknown) {
  return error instanceof ProviderError
    ? error.status !== undefined
      ? [408, 429].includes(error.status) || (error.status >= 500 && error.status <= 599)
      : error.transient
    : error instanceof TypeError && /fetch|network|socket/i.test(error.message);
}

export async function bounded<T>(
  task: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  ms: number,
): Promise<T> {
  parent.throwIfAborted();

  const controller = new AbortController();

  const stop = () => controller.abort(parent.reason);

  parent.addEventListener('abort', stop, { once: true });

  const timer = setTimeout(
    () => controller.abort(new ProviderError('操作超时', undefined, 0, true)),
    ms,
  );

  let listener: () => void = () => {};

  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();

        return task(controller.signal);
      }),
      new Promise<never>((_, reject) => {
        listener = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', stop);
    controller.signal.removeEventListener('abort', listener);
    controller.abort();
  }
}

export function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();

    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };

    const abort = () => {
      end();
      reject(signal.reason);
    };

    const timer = setTimeout(() => {
      end();
      resolve();
    }, ms);

    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function modelTurn(
  provider: Provider,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onText: (s: string) => void,
  config: HarnessConfig,
  metrics: Metrics,
  emit: Emit,
): Promise<ModelTurn> {
  for (let attempt = 0; ; attempt++) {
    let streamed = false;

    const started = Date.now();

    try {
      const result = await bounded(
        (child) =>
          provider.turn(messages, tools, child, (text) => {
            if (!child.aborted) {
              streamed = true;
              onText(text);
            }
          }),
        signal,
        config.modelTimeoutMs,
      );

      metrics.inputTokens += result.usage?.inputTokens ?? 0;
      metrics.outputTokens += result.usage?.outputTokens ?? 0;
      emit('model_end', { attempt, durationMs: Date.now() - started, usage: result.usage ?? null });

      return result;
    } catch (error) {
      // 已输出文本后不自动重试，避免同一段回答被重复追加到前端。
      if (signal.aborted || streamed || !retryable(error) || attempt >= config.maxRetries) {
        throw error;
      }
      const waitMs = Math.min(
        10000,
        Math.max(
          500 * 2 ** attempt + Math.floor(Math.random() * 200),
          error instanceof ProviderError ? error.retryAfterMs : 0,
        ),
      );

      metrics.retries++;
      emit('retry', {
        attempt: attempt + 1,
        waitMs,
        reason: error instanceof Error ? error.message : '模型连接失败',
      });
      await delay(waitMs, signal);
    }
  }
}

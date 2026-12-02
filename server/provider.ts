/** 模型适配层：把模型响应和流式协议转换为统一的文本及工具调用；未配置模型时使用离线演示。 */

import { ProviderError } from './harness/retry';
import type {
  ChatMessage,
  ChatToolCall,
  ModelTurn,
  Provider,
  ToolDefinition,
} from '../shared/types';

export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader(),
    decoder = new TextDecoder();

  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();

      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      let match: RegExpExecArray | null;

      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);

        buffer = buffer.slice(match.index + match[0].length);

        const data = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n');

        if (data) {
          yield data;
        }
      }

      if (done) {
        if (buffer.trim()) {
          const data = buffer
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');

          if (data) {
            yield data;
          }
        }

        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface Chunk {
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: unknown;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export class CompatibleProvider implements Provider {
  constructor(
    readonly baseUrl: string,
    readonly key: string,
    readonly model: string,
  ) {}

  async turn(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal,
    onText: (text: string) => void,
  ): Promise<ModelTurn> {
    const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.key}`,
        'X-Model-Request-Id': crypto.randomUUID(),
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        tools,
        tool_choice: 'auto',
        stream: true,
        max_tokens: 4096,
      }),
    });

    if (!response.ok) {
      const retry = response.headers.get('retry-after');

      const retryMs = retry
        ? Number.isFinite(Number(retry))
          ? Number(retry) * 1000
          : Math.max(0, Date.parse(retry) - Date.now())
        : 0;

      await response.body?.cancel();

      throw new ProviderError(
        `模型服务返回 HTTP ${response.status}，请检查服务地址、模型和密钥配置。`,
        response.status,
        Number.isFinite(retryMs) ? retryMs : 0,
      );
    }

    if (!response.body) {
      throw new Error('模型服务未返回响应流。');
    }
    let usage: ModelTurn['usage'];

    let content = '',
      finished = false;

    const calls = new Map<number, ChatToolCall>();

    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') {
        break;
      }
      let chunk: Chunk;

      try {
        chunk = JSON.parse(data);
      } catch {
        throw new Error('模型流包含无法解析的数据，请重试。');
      }

      if (chunk.error) {
        throw new Error('模型服务报告流式请求失败，请重试。');
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        };
      }
      const choice = chunk.choices?.[0];

      if (!choice) {
        continue;
      }
      if (choice.finish_reason) {
        if (['length', 'content_filter'].includes(choice.finish_reason)) {
          throw new Error('模型输出被截断或拦截，请缩小问题范围后重试。');
        }
        finished = true;
      }

      const delta = choice.delta;

      if (delta?.content) {
        content += delta.content;
        onText(delta.content);
      }

      for (const part of delta?.tool_calls ?? []) {
        let call = calls.get(part.index);

        if (!call) {
          call = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(part.index, call);
        }

        if (part.id) {
          call.id = part.id;
        }
        if (part.function?.name) {
          call.function.name += part.function.name;
        }
        if (part.function?.arguments) {
          call.function.arguments += part.function.arguments;
        }
      }
    }

    if (!finished) {
      throw new ProviderError('模型连接提前结束，当前回复尚未完成，可重试。', undefined, 0, true);
    }
    const result = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);

    if (result.some((c) => !c.id || !c.function.name)) {
      throw new Error('模型工具调用不完整，请重试。');
    }
    return { content, calls: result, usage };
  }
}

export class DemoProvider implements Provider {
  async turn(
    messages: ChatMessage[],
    _tools: ToolDefinition[],
    signal: AbortSignal,
    onText: (text: string) => void,
  ): Promise<ModelTurn> {
    const lastUser = messages.findLastIndex((m) => m.role === 'user');

    const text = messages[lastUser]?.content ?? '';

    const results = messages.slice(lastUser + 1).filter((m) => m.role === 'tool');

    const emit = async (content: string) => {
      for (const piece of content.match(/.{1,12}/gs) ?? []) {
        signal.throwIfAborted();
        onText(piece);
        await Bun.sleep(18);
      }

      return { content, calls: [] };
    };

    if (!/甲市|乙市|丙市|丁市|戊市/.test(text) || !/10月|2026-10/.test(text)) {
      return emit(
        '当前是**离线演示模式**，尚未连接模型。可尝试“甲市2026年10月临时用电异常为什么上升？”。配置项目 `.env` 后可启用真实多轮调查。',
      );
    }
    if (results.length === 0) {
      return {
        content: '',
        calls: [
          {
            id: crypto.randomUUID(),
            type: 'function',
            function: {
              name: 'get_investigation_reference',
              arguments: JSON.stringify({
                kind: 'rules',
                month: '2026-10',
                compareMonth: '2026-09',
              }),
            },
          },
          {
            id: crypto.randomUUID(),
            type: 'function',
            function: {
              name: 'query_anomalies',
              arguments: JSON.stringify({
                region: text.match(/[甲乙丙丁戊]市/)![0],
                month: '2026-10',
                compareMonth: '2026-09',
                view: 'summary',
              }),
            },
          },
        ],
      };
    }
    const payload = JSON.parse(results.at(-1)!.content!);

    const summary = (payload.data ?? payload) as {
      region: string;
      total: number;
      previous: number;
      change: number;
      repeated: number;
    };

    return emit(
      `**离线演示结果 · ${summary.region}2026年10月**\n\n本期异常 **${summary.total} 条**，上期 **${summary.previous} 条**，增加 **${summary.change} 条**；其中 **${summary.repeated} 条**线索在同一主题跨期命中。\n\n规则版本相同，同月真重复已剔除。10月含来源样例标签，9月为合成历史，增减仅供演示，不代表真实业务变化。异常不能直接视为违规。\n\n下一步建议关联合同和已审核工单，区分待核查与存量整改。以上数据来自本地模拟数据库，当前回复由演示程序生成。`,
    );
  }
}

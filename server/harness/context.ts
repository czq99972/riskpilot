/** 上下文管理：保留完整的工具调用与结果配对，按预算裁剪历史和过长结果。 */

import type { ChatMessage } from '../../shared/types';
import { compactToolContent } from './result-summary';

// 按 UTF-8 字节数保守估算，并非模型专用分词器；调用方还需预留输出空间。
export const estimateTokens = (value: unknown) =>
  Math.ceil(new TextEncoder().encode(JSON.stringify(value)).length / 2);

export function completeTranscript(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];

    if (message.role === 'tool') {
      continue;
    }
    if (message.tool_calls?.length) {
      const ids = message.tool_calls.map((call) => call.id),
        results: ChatMessage[] = [];

      for (let j = i + 1; j < messages.length && messages[j].role === 'tool'; j++) {
        results.push(messages[j]);
      }
      if (
        new Set(ids).size === ids.length &&
        ids.every((id) => results.filter((r) => r.tool_call_id === id).length === 1)
      ) {
        result.push(message, ...ids.map((id) => results.find((r) => r.tool_call_id === id)!));
      }
    } else {
      result.push(message);
    }
  }

  return result;
}

export function buildContext(
  system: string,
  history: ChatMessage[][],
  wire: ChatMessage[],
  budget: number,
  toolSchemas: unknown,
) {
  const prefix: ChatMessage = { role: 'system', content: system };

  const current = completeTranscript(wire);

  const changed = new Set<number>();
  const size = () => estimateTokens([prefix, ...current]) + estimateTokens(toolSchemas);
  const beforeTokens = size();
  // 接近上限时预留余量；从旧到新处理完整工具结果，也包括最后一组。
  // 修改的是模型视图，不改wire、检查点或完整结果，恢复会重新应用同样的压缩。
  if (beforeTokens > budget * 0.9) {
    const target = Math.floor(budget * 0.85);
    for (const minimal of [false, true]) {
      for (let i = 0; size() > target && i < current.length; i++) {
        const message = current[i];
        if (message.role !== 'tool' || !message.content) {
          continue;
        }
        const content = compactToolContent(message.content, minimal);
        if (content && content.length < message.content.length) {
          current[i] = { ...message, content };
          changed.add(i);
        }
      }
    }
  }
  const pruned = changed.size;
  if (size() > budget) {
    throw new Error(
      '工具结果已自动压缩，但当前指令与对话仍超过上下文预算，请缩小问题范围或新建调查。',
    );
  }
  const kept: ChatMessage[][] = [];

  let omitted = 0;

  for (let i = history.length - 1; i >= 0; i--) {
    const group = completeTranscript(history[i]);

    if (
      estimateTokens([prefix, ...group, ...kept.flat(), ...current]) + estimateTokens(toolSchemas) >
      budget
    ) {
      omitted = i + 1;

      break;
    }

    kept.unshift(group);
  }

  // 保留原始记录和结构化会话记忆，不用生成式摘要替代原始事实。
  return {
    messages: [prefix, ...kept.flat(), ...current],
    pruned,
    omitted,
    beforeTokens,
    estimatedTokens:
      estimateTokens([prefix, ...kept.flat(), ...current]) + estimateTokens(toolSchemas),
  };
}

import { test, expect } from 'bun:test';
import { buildContext, completeTranscript, estimateTokens } from '../server/harness/context';
import { modelResult } from '../server/harness/tools';
import { compactToolContent } from '../server/harness/result-summary';
import type { ChatMessage, ChatToolCall } from '../shared/types';

const call = (id: string): ChatToolCall => ({
  id,
  type: 'function',
  function: { name: 'query_work_orders', arguments: '{}' },
});

test('latest parallel tool group compacts under budget without mutating persisted protocol', () => {
  const wire: ChatMessage[] = [
    { role: 'user', content: '这些客户之前核查过吗？' },
    { role: 'assistant', content: null, tool_calls: [call('a'), call('b')] },
    {
      role: 'tool',
      tool_call_id: 'a',
      content: modelResult(
        'artifact-a',
        { total: 50, orders: Array(50).fill({ evidence: '很长的核查记录'.repeat(50) }) },
        12000,
      ),
    },
    {
      role: 'tool',
      tool_call_id: 'b',
      content: modelResult(
        'artifact-b',
        {
          total: 20,
          selectionId: 'selection-b',
          customers: Array(20).fill({ notes: '客户证据'.repeat(50) }),
        },
        12000,
      ),
    },
  ];
  const original = structuredClone(wire);
  const result = buildContext('system', [], wire, 2500, []);
  expect(result.pruned).toBe(2);
  expect(result.estimatedTokens).toBeLessThanOrEqual(2500);
  expect(result.beforeTokens).toBeGreaterThan(2500);
  expect(completeTranscript(result.messages)).toEqual(result.messages);
  expect(wire).toEqual(original);
  expect(JSON.parse(result.messages[3].content!).artifactId).toBe('artifact-a');
  expect(JSON.parse(result.messages[3].content!).summary.total).toBe(50);
  expect(JSON.parse(result.messages[4].content!).summary.selectionId).toBe('selection-b');
});

test('serialized tool limit includes escaping and wrapper, preserves metadata without inventing rows', () => {
  const value = { total: 70, customers: Array(100).fill({ notes: '\n"\\'.repeat(500) }) };
  const result = modelResult('00000000-0000-4000-8000-000000000000', value, 1000);
  expect(result.length).toBeLessThanOrEqual(1000);
  const payload = JSON.parse(result);
  expect(payload.summary.total).toBe(70);
  expect(payload.summary.customers).toBeUndefined();
  expect(payload.truncated).toBe(true);
});

test('small latest result remains intact when older result frees sufficient space', () => {
  const wire: ChatMessage[] = [
    { role: 'user', content: '继续' },
    { role: 'assistant', content: null, tool_calls: [call('a')] },
    {
      role: 'tool',
      tool_call_id: 'a',
      content: modelResult('a', { items: '旧结果'.repeat(5000) }, 12000),
    },
    { role: 'assistant', content: null, tool_calls: [call('b')] },
    {
      role: 'tool',
      tool_call_id: 'b',
      content: modelResult('b', { text: '本页已核实证据' }, 2000),
    },
  ];
  const result = buildContext('system', [], wire, 1600, []);
  expect(result.pruned).toBe(1);
  expect(result.messages.at(-1)).toEqual(wire.at(-1)!);
});

test('uncompressible instructions report truthful failure, malformed preview is not treated as evidence', () => {
  expect(() =>
    buildContext('system', [], [{ role: 'user', content: '长指令'.repeat(5000) }], 1000, []),
  ).toThrow('指令与对话');
  const old = JSON.stringify({ artifactId: 'x', truncated: true, preview: '{"total":999,' });
  expect(JSON.parse(compactToolContent(old)!).summary).toEqual({});
  expect(compactToolContent('invalid')).toBeNull();
  expect(estimateTokens('说明')).toBeGreaterThan(0);
});

test('256K deployment budget overrides conservative default and validates output reserve', async () => {
  const { modelBudget } = await import('../server/harness/config');
  expect(modelBudget({ LLM_CONTEXT_TOKENS: '256000', LLM_OUTPUT_RESERVE_TOKENS: '5000' })).toEqual({
    contextTokens: 256000,
    outputReserveTokens: 5000,
  });
  expect(() => modelBudget({ LLM_CONTEXT_TOKENS: '256K' })).toThrow('正整数');
  expect(() => modelBudget({ LLM_CONTEXT_TOKENS: '5000' })).toThrow('大于');
  expect(() => modelBudget({ LLM_OUTPUT_RESERVE_TOKENS: '1000' })).toThrow('4096');
  const wire: ChatMessage[] = [
    { role: 'user', content: '继续' },
    { role: 'assistant', content: null, tool_calls: [call('big')] },
    {
      role: 'tool',
      tool_call_id: 'big',
      content: JSON.stringify({
        artifactId: 'big',
        data: { evidence: '真实工具返回'.repeat(6000) },
      }),
    },
  ];
  const result = buildContext('system', [], wire, 251000, []);
  expect(result.pruned).toBe(0);
  expect(result.estimatedTokens).toBeGreaterThan(19000);
});

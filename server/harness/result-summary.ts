/** 只摘取工具原文中的完整字段，不调用模型生成事实；明细通过artifact回读。 */
const summaryKeys = [
  'error',
  'mock',
  'kind',
  'scope',
  'region',
  'month',
  'compareMonth',
  'unit',
  'units',
  'total',
  'uniqueCustomers',
  'previous',
  'change',
  'repeated',
  'groups',
  'types',
  'states',
  'selectionId',
  'scoreKind',
  'version',
  'totalChars',
  'offset',
  'hasMore',
  'comparable',
  'unknownScoreCount',
  'submitted',
  'persisted',
  'status',
  'sampleCount',
  'usableCount',
  'limitations',
  'note',
];

export function summarizeResult(data: unknown, maxChars = 2400) {
  const summary: Record<string, unknown> = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return summary;
  }
  const source = data as Record<string, unknown>;
  for (const key of summaryKeys) {
    if (source[key] === undefined) {
      continue;
    }
    const next = { ...summary, [key]: source[key] };
    if (JSON.stringify(next).length <= maxChars) {
      summary[key] = source[key];
    }
  }
  return summary;
}

/** 从协议消息中提取已有结构化摘要；旧版截断preview不保证合法JSON，不能解析成事实。 */
export function compactToolContent(content: string, minimal = false): string | null {
  try {
    const payload = JSON.parse(content);
    if (typeof payload.artifactId !== 'string') {
      return null;
    }
    return JSON.stringify({
      artifactId: payload.artifactId,
      pruned: true,
      ...(!minimal ? { summary: summarizeResult(payload.data ?? payload.summary) } : {}),
      note: '明细已从模型上下文移出，摘要仅含保留字段；需要未显示事实时用get_tool_result回读原文，建议limit不超过2000。',
    });
  } catch {
    return null;
  }
}

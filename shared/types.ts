/** 前后端共享协议：定义会话、消息、工具调用及模型适配器的数据结构。 */

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  sessionId: string;
  runId: string;
  role: 'user' | 'assistant';
  content: string;
  status: string;
  createdAt: string;
}

export interface ToolCall {
  id: string;
  sessionId: string;
  runId: string;
  name: string;
  label: string;
  args: Record<string, unknown>;
  result: unknown;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  createdAt: string;
}

export interface Run {
  id: string;
  sessionId: string;
  status: RunStatus;
  error: string | null;
  createdAt: string;
}

export interface Detail {
  session: Session;
  messages: Message[];
  tools: ToolCall[];
  runs: Run[];
  eventCursor?: number;
  queue?: { id: string; kind: string; content: string; status: string }[];
  harness?: Record<
    string,
    { plan: { step: string; status: string }[]; metrics: Record<string, number> }
  >;
}

export interface Config {
  mode: 'live' | 'demo';
  model: string;
  dataLabel: string;
}

export interface StreamEvent {
  seq: number;
  type: string;
  data: unknown;
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ModelTurn {
  content: string;
  calls: ChatToolCall[];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface Provider {
  turn(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal,
    onText: (text: string) => void,
  ): Promise<ModelTurn>;
}

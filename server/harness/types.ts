/** Harness（运行控制层）的共享契约：运行预算、检查点、工具接口和扩展钩子。 */

import type { ChatMessage, ChatToolCall, ModelTurn, ToolDefinition } from '../../shared/types';

export interface HarnessConfig {
  /** 单次调查允许的模型轮数；恢复时不重置。 */
  maxTurns: number;
  /** 整次调查的工具调用总额度。 */
  maxTools: number;
  /** 单个模型响应最多允许的工具调用数。 */
  maxToolsPerTurn: number;
  /** 单轮模型调用额外重试次数，不包含首次请求。 */
  maxRetries: number;
  /** 一次启动或恢复后的总运行时限，单位毫秒。 */
  deadlineMs: number;
  /** 单次模型请求与模型钩子的时限，单位毫秒。 */
  modelTimeoutMs: number;
  /** 单次工具及其钩子的时限，单位毫秒。 */
  toolTimeoutMs: number;
  /** 上下文估算窗口，使用近似 token 数。 */
  contextTokens: number;
  /** 为模型输出预留的空间，从输入预算中扣除。 */
  outputReserveTokens: number;
  /** 发送给模型的工具结果字符上限，完整原文另存。 */
  maxResultChars: number;
  /** 共享工具允许的最大并发数。 */
  parallelism: number;
}

export const defaults: HarnessConfig = {
  maxTurns: 16,
  maxTools: 48,
  maxToolsPerTurn: 8,
  maxRetries: 2,
  deadlineMs: 180000,
  modelTimeoutMs: 60000,
  toolTimeoutMs: 15000,
  contextTokens: 24000,
  outputReserveTokens: 5000,
  maxResultChars: 12000,
  parallelism: 3,
};

export interface Metrics {
  turns: number;
  tools: number;
  retries: number;
  inputTokens: number;
  outputTokens: number;
  startedAt: number;
}

export interface PlanItem {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface Checkpoint {
  version: 1;
  dataset: string;
  /** 已完整提交的模型协议消息，用于继续推理。 */
  wire: ChatMessage[];
  output: string;
  metrics: Metrics;
  plan: PlanItem[];
  /** 最终回答因证据或计划不满足要求而被纠正的累计次数。 */
  gateAttempts: number;
}

export interface ToolSpec {
  definition: ToolDefinition;
  label: string;
  /** shared 可并发；exclusive 作为屏障顺序执行。 */
  concurrency: 'shared' | 'exclusive';
  /** 是否允许在同一运行中复用同参数的成功结果。 */
  cacheable: boolean;
  validate(args: unknown): Record<string, unknown>;
  execute(args: Record<string, unknown>, signal: AbortSignal): unknown | Promise<unknown>;
  commit?(args: Record<string, unknown>, result: unknown): void;
}

export interface ToolContext {
  runId: string;
  sessionId: string;
  call: ChatToolCall;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export interface HarnessHooks {
  /** 模型请求前的扩展点，可检查上下文。 */
  beforeModel?(messages: ChatMessage[], signal: AbortSignal): void | Promise<void>;
  /** 工具执行前的拦截点，返回 block 可阻止执行。 */
  beforeTool?(context: ToolContext): void | { block: string } | Promise<void | { block: string }>;
  /** 工具成功执行后的观察点；会在提交会话上下文之前运行。 */
  afterTool?(context: ToolContext, result: unknown): void | Promise<void>;
  /** 结束前的检查点，返回字符串可要求模型纠正回答。 */
  beforeFinalize?(
    turn: ModelTurn,
    wire: ChatMessage[],
    signal: AbortSignal,
  ): void | string | Promise<void | string>;
}

export type Emit = (type: string, data: unknown) => void;

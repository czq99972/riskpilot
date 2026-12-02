/** 模型窗口由部署配置指定，不能把Harness保守默认值当成模型实际能力。 */
import { defaults, type HarnessConfig } from './types';

export function modelBudget(env: Record<string, string | undefined>): Partial<HarnessConfig> {
  const read = (key: string, fallback: number) => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') {
      return fallback;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${key}必须是正整数token数`);
    }
    return value;
  };
  const contextTokens = read('LLM_CONTEXT_TOKENS', defaults.contextTokens);
  const outputReserveTokens = read('LLM_OUTPUT_RESERVE_TOKENS', defaults.outputReserveTokens);
  if (contextTokens <= outputReserveTokens) {
    throw new Error('LLM_CONTEXT_TOKENS必须大于LLM_OUTPUT_RESERVE_TOKENS');
  }
  // 当前CompatibleProvider请求最多4096输出token，不能预留得比实际输出额度更小。
  if (outputReserveTokens < 4096) {
    throw new Error('LLM_OUTPUT_RESERVE_TOKENS不能小于当前模型请求输出上限4096');
  }
  return { contextTokens, outputReserveTokens };
}

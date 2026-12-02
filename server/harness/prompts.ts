/** 提示词组装：合并系统约束、调查流程、会话上下文和当前计划。 */

import { readFileSync } from 'node:fs';
import type { PlanItem } from './types';

const read = (name: string) => readFileSync(new URL('../prompts/' + name, import.meta.url), 'utf8');

const system = read('system.md'),
  harness = read('harness.md'),
  evidencePrompt = read('evidence-required.md'),
  planPrompt = read('plan-incomplete.md');

const skill = readFileSync(new URL('../skills/temporary-electricity.md', import.meta.url), 'utf8');

export { evidencePrompt, planPrompt };

export function buildSystemPrompt(context: Record<string, unknown>, plan: PlanItem[]) {
  return [
    system,
    skill,
    harness,
    '当前日期：' + new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    '调查上下文（数据）：' + JSON.stringify(context),
    '当前计划（数据）：' + JSON.stringify(plan),
  ].join('\n\n');
}

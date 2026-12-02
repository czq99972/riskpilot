import type { ModelTurn } from '../../shared/types';
import { Store } from '../db';
import type { Checkpoint } from './types';
import { evidencePrompt, planPrompt } from './prompts';

/** 按业务能力检查证据，不把“查过任意工具”当作评分/曲线/工单证据。仍不替代逐数字校验。 */
export function checkFinalAnswer(
  store: Store,
  runId: string,
  state: Checkpoint,
  turn: ModelTurn,
  prompt: string,
  correction: void | string,
): void | string {
  const lastUserIndex = state.wire.findLastIndex(
    (m) => m.role === 'user' && m.content !== evidencePrompt && m.content !== planPrompt,
  );
  const latestUser = state.wire[lastUserIndex]?.content ?? prompt;
  const successes = store.db
    .query<{ id: string; name: string; args: string }, [string]>(
      "SELECT id,name,args FROM tool_calls WHERE runId=? AND status='completed'",
    )
    .all(runId);
  const used = new Set<string>();
  for (const m of state.wire.slice(lastUserIndex + 1)) {
    if (m.role !== 'tool') {
      continue;
    }
    try {
      const id = JSON.parse(m.content ?? '{}').artifactId;
      const call = successes.find((c) => c.id === id);
      if (call) {
        const args = JSON.parse(call.args) as Record<string, unknown>;
        if (['query_anomalies', 'get_customer_detail', 'query_work_orders'].includes(call.name)) {
          used.add('data');
        }
        if (call.name === 'get_investigation_reference' && args.kind === 'scope') {
          used.add('scope');
        }
        if (call.name === 'generate_inspection_drafts') {
          used.add('draft');
        }
        if (
          call.name === 'query_anomalies' &&
          (args.sortBy === 'risk' || args.minScoreExclusive !== undefined)
        ) {
          used.add('risk');
        }
        if (call.name === 'get_customer_detail') {
          const sections = (args.sections ?? ['evidence']) as string[];
          if (sections.includes('risk') || (sections.includes('timeline') && args.compareMonth)) {
            used.add('risk');
          }
          if (sections.includes('load')) {
            used.add('load');
          }
        }
        if (call.name === 'query_work_orders') {
          used.add('orders');
          if (args.includeFeedback) {
            used.add('feedback');
          }
        }
      }
    } catch {}
  }
  const reference =
    /[甲乙丙丁戊]市|全省|C\d{4}|这个|该户|该用户|该客户|这些|这批|本月|这个月|这次|最近|哪些|有没有/.test(
      latestUser,
    );
  const business =
    /异常|电量|合同|客户|用户|趋势|增长|增加|评分|高风险|核查|工单|整改|临代正|用电|筛查/.test(
      latestUser,
    );
  const clarification =
    /[？?]/.test(turn.content) &&
    /请.*(?:提供|确认|补充|明确)|哪个|哪一|什么月份/.test(turn.content) &&
    !/[0-9]+\s*(?:条|户|分|kWh|千瓦时)/i.test(turn.content);
  const capabilityMissing =
    /(?:没有|缺少|尚无|不支持|未接入|超出).*(?:数据|评分|曲线|月份|模型|覆盖)/.test(turn.content) &&
    used.has('scope') &&
    !/[0-9]+\s*(?:条|户|分|kWh|千瓦时)/i.test(turn.content);
  if (reference && business && !clarification && !capabilityMissing) {
    const requirements: string[][] = [];
    const feedback = /改进.*模型|用于.*评分模型|已审核.*优化/.test(latestUser);
    if (feedback) {
      requirements.push(['feedback']);
    } else if (/草稿/.test(latestUser)) {
      requirements.push(['draft']);
    } else if (/评分|高风险|风险最高/.test(latestUser)) {
      requirements.push(['risk']);
    }
    if (/凌晨|曲线|用电特征|三个月.*电量|三月.*电量/.test(latestUser)) {
      requirements.push(['load']);
    }
    if (/工单.*原因/.test(latestUser)) {
      requirements.push(['orders']);
    }
    if (!requirements.length) {
      requirements.push(['data']);
    }
    if (requirements.some((group) => !group.some((name) => used.has(name)))) {
      correction = evidencePrompt;
    }
  }
  if (
    !correction &&
    state.plan.some((p) => p.status !== 'completed') &&
    !/未完成|尚未|缺少|无法|待核查/.test(turn.content)
  ) {
    correction = planPrompt;
  }
  return correction;
}

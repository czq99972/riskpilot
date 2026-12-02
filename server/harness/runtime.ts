import type { Provider } from '../../shared/types';
import { Store } from '../db';
import { checkpointDataset } from '../seed';
import { buildContext } from './context';
import { modelTurn, bounded } from './retry';
import { ToolScheduler, fingerprint } from './tools';
import { defaults, type Checkpoint, type HarnessConfig, type HarnessHooks } from './types';
import { createToolSpecs } from './tool-registry';
import { buildSystemPrompt } from './prompts';
import { checkFinalAnswer } from './finalization';
import { createRunState } from './run-state';

/** 调查执行器：协调模型、工具和检查点，直到回答完成或运行预算耗尽。 */
export class AgentHarness {
  readonly config: HarnessConfig;

  constructor(
    readonly store: Store,
    readonly provider: Provider,
    config: Partial<HarnessConfig> = {},
    readonly hooks: HarnessHooks = {},
  ) {
    this.config = { ...defaults, ...config };

    for (const [key, value] of Object.entries(this.config)) {
      if (!Number.isSafeInteger(value) || (key === 'maxRetries' ? value < 0 : value <= 0)) {
        throw new Error('无效harness配置：' + key);
      }
    }
    if (this.config.contextTokens <= this.config.outputReserveTokens) {
      throw new Error('上下文预算必须大于输出预留');
    }
  }

  /** 读取上一次完整提交的运行状态。 */
  checkpoint(runId: string): Checkpoint | null {
    const row = this.store.db
      .query<{ state: string }, [string]>('SELECT state FROM harness_checkpoints WHERE runId=?')
      .get(runId);

    return row ? JSON.parse(row.state) : null;
  }

  /** 执行一轮调查：准备上下文 → 调用模型 → 调用工具或检查回答 → 保存状态。 */
  async run(
    sessionId: string,
    runId: string,
    messageId: string,
    prompt: string,
    controller: AbortController,
    resume = false,
  ) {
    const signal = controller.signal,
      emit = (type: string, data: unknown) => this.store.emit(runId, type, data);

    const initial: Checkpoint = {
      version: 1,
      dataset: checkpointDataset(this.store.db),
      wire: [{ role: 'user', content: prompt }],
      output: '',
      metrics: {
        turns: 0,
        tools: 0,
        retries: 0,
        inputTokens: 0,
        outputTokens: 0,
        startedAt: Date.now(),
      },
      plan: [],
      gateAttempts: 0,
    };

    const state = resume ? this.checkpoint(runId)! : initial;

    if (!state || state.dataset !== checkpointDataset(this.store.db)) {
      throw new Error('检查点不存在或数据版本已变化，请新建调查。');
    }
    // 恢复运行只重新给予执行时间，不重置已消耗的模型和工具调用额度。
    const timer = setTimeout(
      () => controller.abort(new Error('本次调查达到运行时限，可从检查点继续。')),
      this.config.deadlineMs,
    );

    // 流式文本与可恢复状态分开管理，只在完整轮次边界提交检查点。
    const runState = createRunState(this.store, sessionId, runId, messageId, state, emit);

    const { save, append, replace, drainSteering, finish } = runState;

    const specs = createToolSpecs(this.store, sessionId, state, emit);

    const scheduler = new ToolScheduler(this.store, specs, this.config, this.hooks);

    try {
      state.metrics.tools = Math.max(
        state.metrics.tools,
        this.store.db
          .query<{ n: number }, [string]>('SELECT COUNT(*) n FROM tool_calls WHERE runId=?')
          .get(runId)!.n,
      );

      if (resume) {
        replace(state.output);
      }
      save();
      emit(resume ? 'run_resumed' : 'run_start', { runId, messageId });

      let sameBatch = 0,
        lastBatch = '';

      const prefix = buildSystemPrompt(this.store.context(sessionId), state.plan);

      while (state.metrics.turns < this.config.maxTurns) {
        signal.throwIfAborted();
        drainSteering();

        // 第一阶段：接收补充指令后，在预算范围内准备模型上下文。
        const context = buildContext(
          prefix,
          this.store.historyGroups(sessionId, runId),
          state.wire,
          this.config.contextTokens - this.config.outputReserveTokens,
          specs.map((s) => s.definition),
        );

        emit('context_prepared', {
          estimatedTokens: context.estimatedTokens,
          beforeTokens: context.beforeTokens,
          omittedRuns: context.omitted,
          prunedResults: context.pruned,
        });
        await bounded(
          async (child) => {
            await this.hooks.beforeModel?.(context.messages, child);
          },
          signal,
          this.config.modelTimeoutMs,
        );
        state.metrics.turns++;
        save();
        emit('turn_start', { turn: state.metrics.turns });

        // 记住本轮开始前的文本，最终回答被拦截时可以撤回本轮输出。
        const boundaryOutput = runState.output;

        const turn = await modelTurn(
          this.provider,
          context.messages,
          specs.map((s) => s.definition),
          signal,
          append,
          this.config,
          state.metrics,
          emit,
        );

        signal.throwIfAborted();

        // 第二阶段：没有工具调用时，先检查证据和计划，再决定是否结束。
        if (!turn.calls.length) {
          if (!turn.content.trim()) {
            throw new Error('模型未生成有效回复');
          }
          let correction = await bounded(
            async (child) => this.hooks.beforeFinalize?.(turn, state.wire, child),
            signal,
            this.config.modelTimeoutMs,
          );

          correction = checkFinalAnswer(this.store, runId, state, turn, prompt, correction);

          if (correction) {
            replace(boundaryOutput);
            state.gateAttempts++;
            emit('finalize_blocked', { reason: correction, attempt: state.gateAttempts });

            if (state.gateAttempts > 2) {
              throw new Error('模型未满足证据/完成条件，已停止；请调整问题后重试。');
            }
            state.wire.push(
              { role: 'assistant', content: turn.content },
              { role: 'user', content: correction },
            );
            state.output = runState.output;
            save();

            continue;
          }

          state.wire.push({ role: 'assistant', content: turn.content });
          state.output = runState.output;
          save();

          if (drainSteering()) {
            append('\n\n');
            state.output = runState.output;
            save();

            continue;
          }

          finish('completed', null);

          return runState.status;
        }

        // 第三阶段：检测无进展的重复查询，防止工具循环耗尽预算。
        const signature = turn.calls
          .map((c) => {
            try {
              return fingerprint(c.function.name, JSON.parse(c.function.arguments));
            } catch {
              return c.function.name + ':' + c.function.arguments;
            }
          })
          .join('|');

        sameBatch = signature === lastBatch ? sameBatch + 1 : 1;
        lastBatch = signature;

        if (sameBatch > 3) {
          throw new Error('连续重复相同工具查询，未取得新进展，已停止。');
        }
        // 模型请求及对应工具结果必须成组提交，避免恢复后出现未配对的工具消息。
        const results = await scheduler.batch(
          turn.calls,
          sessionId,
          runId,
          signal,
          state.metrics,
          emit,
        );

        state.wire.push(
          { role: 'assistant', content: turn.content || null, tool_calls: turn.calls },
          ...results,
        );

        if (turn.content) {
          append('\n\n');
        }
        state.output = runState.output;
        save();
        emit('turn_end', { turn: state.metrics.turns, metrics: state.metrics });
        signal.throwIfAborted();
      }

      throw new Error('本次调查达到模型轮数上限，请缩小范围后新建调查。');
    } catch (error) {
      save();
      finish(
        signal.aborted ? 'cancelled' : 'failed',
        error instanceof Error ? error.message : '调查运行失败',
      );

      return runState.status;
    } finally {
      clearTimeout(timer);
    }
  }
}

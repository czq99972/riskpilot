import { test, expect } from 'bun:test';
import { Store, openDatabase } from '../server/db';
import { seed } from '../server/seed';
import { AgentService } from '../server/harness/service';
import { DemoProvider } from '../server/provider';
import { ProviderError, retryable, bounded, delay } from '../server/harness/retry';
import { buildContext, completeTranscript } from '../server/harness/context';
import { ToolScheduler, modelResult } from '../server/harness/tools';
import { defaults, type Metrics, type ToolSpec } from '../server/harness/types';
import type { Provider, ChatMessage, ModelTurn, ChatToolCall } from '../shared/types';

const call = (name: string, args: unknown, id = crypto.randomUUID()): ChatToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

const answer = (content = '已完成'): ModelTurn => ({ content, calls: [] });

function setup(provider: Provider, hooks = {}) {
  const db = openDatabase(':memory:');

  seed(db);

  const store = new Store(db);

  const session = store.createSession();

  return {
    db,
    store,
    session,
    agent: new AgentService(store, provider, { modelTimeoutMs: 1000, deadlineMs: 5000 }, hooks),
  };
}

async function settled(agent: AgentService, id: string) {
  for (let i = 0; i < 1000 && agent.active.has(id); i++) {
    await Bun.sleep(5);
  }
  expect(agent.active.has(id)).toBe(false);
}

const scripted = (
  fn: (messages: ChatMessage[], n: number) => ModelTurn | Promise<ModelTurn>,
): Provider => {
  let n = 0;

  return {
    async turn(messages, _tools, _signal, text) {
      const result = await fn(messages, ++n);

      text(result.content);

      return result;
    },
  };
};

test('demo completes using real tools and persists complete checkpoint / telemetry', async () => {
  const { store, session, agent } = setup(new DemoProvider());

  const { runId } = agent.start(session.id, '甲市2026年10月临时用电异常情况');

  await settled(agent, session.id);
  expect(store.run(runId)?.status).toBe('completed');
  expect(store.detail(session.id)?.messages.at(-1)?.content).toContain('甲市2026年10月');
  expect(store.detail(session.id)?.messages.at(-1)?.content).not.toContain('undefined');
  expect(store.detail(session.id)?.tools).toHaveLength(2);
  expect(agent.harness.checkpoint(runId)?.wire.filter((m) => m.role === 'tool')).toHaveLength(2);
  expect(store.events(runId, 0).some((e) => e.type === 'context_prepared')).toBe(true);
});
test('retry classification excludes auth/bad requests and includes transient status', () => {
  for (const status of [400, 401, 403, 404]) {
    expect(retryable(new ProviderError('HTTP', status))).toBe(false);
  }
  for (const status of [408, 429, 500, 503]) {
    expect(retryable(new ProviderError('HTTP', status))).toBe(true);
  }
});
test('transient pre-output failure retries, partial stream does not replay', async () => {
  let calls = 0;

  const provider: Provider = {
    async turn(_m, _t, _s, emit) {
      calls++;

      if (calls === 1) {
        throw new ProviderError('busy', 503);
      }
      emit('成功');

      return answer('成功');
    },
  };

  const a = setup(provider);

  const r = a.agent.start(a.session.id, '你好');

  await settled(a.agent, a.session.id);
  expect(calls).toBe(2);
  expect(a.store.run(r.runId)?.status).toBe('completed');

  let partialCalls = 0;

  const b = setup({
    async turn(_m, _t, _s, emit) {
      partialCalls++;
      emit('部分');

      throw new ProviderError('断流', undefined, 0, true);
    },
  });

  const r2 = b.agent.start(b.session.id, '你好');

  await settled(b.agent, b.session.id);
  expect(partialCalls).toBe(1);
  expect(b.store.run(r2.runId)?.status).toBe('failed');
});
test('abort breaks a provider that ignores its signal', async () => {
  const { agent, store, session } = setup({ turn: () => new Promise<ModelTurn>(() => {}) });

  const { runId } = agent.start(session.id, '测试停止');

  agent.stop(session.id);
  await settled(agent, session.id);
  expect(store.run(runId)?.status).toBe('cancelled');
});
test('context retains paired groups, excludes orphan results and caps input', () => {
  const c = call('x', {});

  const group: ChatMessage[] = [
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: null, tool_calls: [c] },
    { role: 'tool', tool_call_id: c.id, content: 'x'.repeat(5000) },
  ];

  expect(completeTranscript(group.slice(0, 2))).toHaveLength(1);

  const context = buildContext('system', [group], [{ role: 'user', content: '新问题' }], 100, []);

  expect(context.omitted).toBe(1);
  expect(context.estimatedTokens).toBeLessThanOrEqual(100);
  expect(context.messages.at(-1)?.content).toBe('新问题');

  const incomplete: ChatMessage[] = [{ role: 'tool', content: 'orphan', tool_call_id: 'missing' }];

  expect(completeTranscript(incomplete)).toEqual([]);
});
test('tool result limit creates an artifact reference', () => {
  const result = JSON.parse(modelResult('id', { large: 'x'.repeat(9000) }, 1000));

  expect(result.truncated).toBe(true);
  expect(result.artifactId).toBe('id');
  expect(JSON.stringify(result).length).toBeLessThan(1200);
});
test('evidence gate rejects ungrounded final answers and allows corrective query', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? answer('甲市有99条异常')
        : n === 2
          ? {
              content: '',
              calls: [
                call('query_anomalies', { region: '甲市', month: '2026-10', view: 'summary' }),
              ],
            }
          : answer('甲市有30条异常'),
    ),
  );

  const { runId } = a.agent.start(a.session.id, '甲市2026-10异常情况');

  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
  expect(a.store.detail(a.session.id)?.messages.at(-1)?.content).not.toContain('99');
  expect(a.store.events(runId, 0).some((e) => e.type === 'finalize_blocked')).toBe(true);

  const b = setup(scripted(() => answer('甲市有99条异常')));

  const r = b.agent.start(b.session.id, '甲市2026-10异常情况');

  await settled(b.agent, b.session.id);
  expect(b.store.run(r.runId)?.status).toBe('failed');
});
test('invalid arguments become paired error results; next query can recover', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? { content: '', calls: [call('query_anomalies', { region: '不存在' })] }
        : n === 2
          ? {
              content: '',
              calls: [call('get_investigation_reference', { kind: 'rules', month: '2026-10' })],
            }
          : answer(),
    ),
  );

  const { runId } = a.agent.start(a.session.id, '核对规则');

  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
  expect(a.store.detail(a.session.id)?.tools.map((t) => t.status)).toEqual(['failed', 'completed']);
  expect(completeTranscript(a.agent.harness.checkpoint(runId)!.wire)).toEqual(
    a.agent.harness.checkpoint(runId)!.wire,
  );
});
test('completed tools survive failure and resume without executing again', async () => {
  let n = 0;

  const provider: Provider = {
    async turn(_m, _t, _s, emit) {
      n++;

      if (n === 1) {
        return {
          content: '',
          calls: [call('get_investigation_reference', { kind: 'rules', month: '2026-10' })],
        };
      }
      if (n === 2) {
        throw new ProviderError('auth', 401);
      }
      emit('恢复完成');

      return answer('恢复完成');
    },
  };

  const a = setup(provider);

  const { runId } = a.agent.start(a.session.id, '规则说明');

  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('failed');
  a.agent.resume(a.session.id, runId);
  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
  expect(a.store.detail(a.session.id)?.tools).toHaveLength(1);
  expect(a.agent.harness.checkpoint(runId)?.metrics.turns).toBe(3);
});
test('steering is injected at a safe boundary and pending follow-up starts next run', async () => {
  let release: () => void = () => {};

  const ready = new Promise<void>((r) => {
    release = r;
  });

  const observed: ChatMessage[][] = [];

  const a = setup(
    scripted(async (m, n) => {
      observed.push(structuredClone(m));

      if (n === 1) {
        await ready;

        return answer('先前回复');
      }

      return answer('已处理补充');
    }),
  );

  const { runId } = a.agent.start(a.session.id, '先做A');

  a.agent.enqueue(a.session.id, '改为B', 'steering');
  a.agent.enqueue(a.session.id, '再做C', 'follow_up');
  release();
  await settled(a.agent, a.session.id);
  expect(observed.some((ms) => ms.some((m) => m.content === '改为B'))).toBe(true);
  expect(a.store.detail(a.session.id)?.runs).toHaveLength(2);
  expect(a.store.run(runId)?.status).toBe('completed');
});
test('stop does not automatically run pending follow-ups', async () => {
  const a = setup({ turn: () => new Promise<ModelTurn>(() => {}) });

  a.agent.start(a.session.id, 'A');
  a.agent.enqueue(a.session.id, 'B', 'follow_up');
  a.agent.stop(a.session.id);
  await settled(a.agent, a.session.id);
  expect(a.store.detail(a.session.id)?.runs).toHaveLength(1);
  expect(a.store.detail(a.session.id)?.queue).toHaveLength(1);
});
test('plan updates persist and are returned to UI', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [call('update_plan', { steps: [{ step: '核对规则', status: 'completed' }] })],
          }
        : answer(),
    ),
  );

  const { runId } = a.agent.start(a.session.id, '测试计划');

  await settled(a.agent, a.session.id);
  expect(a.store.detail(a.session.id)?.harness?.[runId].plan[0].step).toBe('核对规则');
});
test('before-tool policy blocks execution, errors stay protocol complete', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [call('get_investigation_reference', { kind: 'rules', month: '2026-10' })],
          }
        : answer(),
    ),
    { beforeTool: () => ({ block: '策略拒绝' }) },
  );

  a.agent.start(a.session.id, '规则');
  await settled(a.agent, a.session.id);
  expect(a.store.detail(a.session.id)?.tools[0].result).toEqual({ error: '策略拒绝' });
});
test('shared tasks overlap, exclusive tasks form a barrier, replay is cached', async () => {
  const a = setup(scripted(() => answer()));

  const { runId } = a.agent.start(a.session.id, '准备');

  await settled(a.agent, a.session.id);

  const log: string[] = [];

  let executions = 0;

  const spec = (name: string, concurrency: 'shared' | 'exclusive'): ToolSpec => ({
    definition: { type: 'function', function: { name, description: name, parameters: {} } },
    label: name,
    concurrency,
    cacheable: true,
    validate: () => ({}),
    async execute() {
      executions++;
      log.push(name + ' start');
      await Bun.sleep(10);
      log.push(name + ' end');

      return { ok: true };
    },
  });

  const scheduler = new ToolScheduler(
    a.store,
    [spec('a', 'shared'), spec('b', 'shared'), spec('c', 'exclusive')],
    defaults,
  );

  const metrics: Metrics = {
    turns: 0,
    tools: 0,
    retries: 0,
    inputTokens: 0,
    outputTokens: 0,
    startedAt: Date.now(),
  };

  await scheduler.batch(
    [call('a', {}), call('b', {}), call('c', {})],
    a.session.id,
    runId,
    new AbortController().signal,
    metrics,
    () => {},
  );
  expect(log.indexOf('b start')).toBeLessThan(log.indexOf('a end'));
  expect(log.indexOf('c start')).toBeGreaterThan(log.indexOf('b end'));
  await scheduler.batch(
    [call('a', {})],
    a.session.id,
    runId,
    new AbortController().signal,
    metrics,
    () => {},
  );
  expect(executions).toBe(3);
});
test('artifact reader enforces session isolation', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [
              call('get_tool_result', { artifactId: '00000000-0000-4000-8000-000000000000' }),
            ],
          }
        : answer(),
    ),
  );

  a.agent.start(a.session.id, '回读');
  await settled(a.agent, a.session.id);
  expect(a.store.detail(a.session.id)?.tools[0].status).toBe('failed');
});
test('bounded waits and delays are cancellable', async () => {
  const c = new AbortController();

  const p = bounded(() => new Promise(() => {}), c.signal, 1000);

  c.abort(new Error('stop'));
  await expect(p).rejects.toThrow('stop');

  const d = new AbortController();

  const sleep = delay(1000, d.signal);

  d.abort(new Error('cancel'));
  await expect(sleep).rejects.toThrow('cancel');
});
test('process restart recovery marks run interrupted and resumes its checkpoint', async () => {
  const a = setup(scripted(() => answer('完成')));

  const { runId } = a.agent.start(a.session.id, '继续任务');

  await settled(a.agent, a.session.id);
  a.db.run("UPDATE runs SET status='running' WHERE id=?", [runId]);
  a.store.recover();
  expect(a.store.run(runId)?.status).toBe('interrupted');

  const restored = new AgentService(
    new Store(a.db),
    scripted(() => answer('重启后完成')),
  );

  restored.resume(a.session.id, runId);
  await settled(restored, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
});
test('repeated tool batches terminate instead of looping indefinitely', async () => {
  const a = setup(
    scripted(() => ({
      content: '',
      calls: [call('get_investigation_reference', { kind: 'rules', month: '2026-10' })],
    })),
  );

  const { runId } = a.agent.start(a.session.id, '规则');

  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('failed');
  expect(a.store.run(runId)?.error).toContain('重复');
  expect(a.store.detail(a.session.id)?.tools).toHaveLength(3);
});
test('foreign session artifact cannot be read even when its ID exists', async () => {
  const artifactId = crypto.randomUUID();

  const a = setup(
    scripted((_m, n) =>
      n === 1 ? { content: '', calls: [call('get_tool_result', { artifactId })] } : answer(),
    ),
  );

  const foreign = a.store.createSession(),
    foreignRun = crypto.randomUUID();

  a.db.run("INSERT INTO runs(id,sessionId,status,createdAt) VALUES(?,?,'completed',?)", [
    foreignRun,
    foreign.id,
    new Date().toISOString(),
  ]);
  a.db.run('INSERT INTO tool_calls VALUES(?,?,?,?,?,?,?,?,?)', [
    artifactId,
    foreign.id,
    foreignRun,
    'secret',
    'secret',
    '{}',
    '{"secret":"must not leak"}',
    'completed',
    new Date().toISOString(),
  ]);
  a.agent.start(a.session.id, '回读');
  await settled(a.agent, a.session.id);

  const tool = a.store.detail(a.session.id)!.tools[0];

  expect(tool.status).toBe('failed');
  expect(JSON.stringify(tool.result)).not.toContain('must not leak');
});
test('tool budget prevents an oversized batch from executing', async () => {
  const a = setup(
    scripted(() => ({
      content: '',
      calls: Array.from({ length: 9 }, () =>
        call('get_investigation_reference', { kind: 'rules', month: '2026-10' }),
      ),
    })),
  );

  const { runId } = a.agent.start(a.session.id, '规则');

  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('failed');
  expect(a.store.detail(a.session.id)?.tools).toHaveLength(0);
});
test('abort during a tool batch prevents later exclusive tool side effects', async () => {
  const a = setup(scripted(() => answer()));

  const { runId } = a.agent.start(a.session.id, '准备');

  await settled(a.agent, a.session.id);

  let secondExecuted = false;

  const spec: ToolSpec = {
    definition: {
      type: 'function',
      function: { name: 'slow', description: 'slow', parameters: {} },
    },
    label: 'slow',
    concurrency: 'exclusive',
    cacheable: false,
    validate: () => ({}),
    execute: (_a, signal) => delay(1000, signal),
  };

  const next: ToolSpec = {
    ...spec,
    definition: {
      type: 'function',
      function: { name: 'next', description: 'next', parameters: {} },
    },
    execute: () => {
      secondExecuted = true;

      return {};
    },
  };

  const scheduler = new ToolScheduler(a.store, [spec, next], defaults);

  const controller = new AbortController();

  const metrics: Metrics = {
    turns: 0,
    tools: 0,
    retries: 0,
    inputTokens: 0,
    outputTokens: 0,
    startedAt: Date.now(),
  };

  const pending = scheduler.batch(
    [call('slow', {}), call('next', {})],
    a.session.id,
    runId,
    controller.signal,
    metrics,
    () => {},
  );

  controller.abort(new Error('stop'));

  const result = await pending;

  expect(secondExecuted).toBe(false);
  expect(result).toHaveLength(2);
  expect(result.every((r) => JSON.parse(r.content!).data.error)).toBe(true);
});

test('follow-up score claims require score evidence, not an unrelated successful query', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [call('query_anomalies', { region: '甲市', month: '2026-10', view: 'summary' })],
          }
        : answer('这个客户风险评分9分'),
    ),
  );
  const { runId } = a.agent.start(a.session.id, '这个客户为什么评分较高？');
  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('failed');
  expect(a.store.events(runId, 0).some((e) => e.type === 'finalize_blocked')).toBe(true);
});

test('new score tool participates in loop, checkpoint and selection memory', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [
              call('get_customer_detail', {
                customerIds: ['C2102'],
                month: '2026-10',
                sections: ['risk'],
              }),
            ],
          }
        : answer('该客户演示评分8分，非真实模型评分。'),
    ),
  );
  const { runId } = a.agent.start(a.session.id, '这个客户为什么评分较高？');
  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
  expect(a.store.context(a.session.id).lastCustomerIds).toEqual(['C2102']);
  expect(a.store.detail(a.session.id)?.tools[0].name).toBe('get_customer_detail');
});

test('imported evidence invalidates old checkpoints and refuses imports during active runs', async () => {
  const { importEvidence } = await import('../server/investigation/import');
  const a = setup(
    scripted(() => {
      throw new ProviderError('auth', 401);
    }),
  );
  const { runId } = a.agent.start(a.session.id, '规则');
  expect(() => importEvidence(a.store, { readings: [] })).toThrow('停止');
  await settled(a.agent, a.session.id);
  importEvidence(a.store, {
    readings: [
      { customerId: 'C2102', day: '2026-10-01', slot: 0, kwh: 1, provenance: 'synthetic' },
    ],
  });
  expect(() => a.agent.resume(a.session.id, runId)).toThrow('兼容');
});

test('feedback improvement question accepts evaluation evidence without demanding unrelated score lookup', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [call('query_work_orders', { month: '2026-10', includeFeedback: true })],
          }
        : answer('这批核查结果缺少已审核标签，暂时无法训练。'),
    ),
  );
  const { runId } = a.agent.start(a.session.id, '这批核查结果能否用于改进临代正风险评分模型？');
  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('completed');
});

test('merged detail evidence section cannot satisfy a score question', async () => {
  const a = setup(
    scripted((_m, n) =>
      n === 1
        ? {
            content: '',
            calls: [
              call('get_customer_detail', {
                customerIds: ['C2102'],
                month: '2026-10',
                sections: ['evidence'],
              }),
            ],
          }
        : answer('这个客户风险评分9分'),
    ),
  );
  const { runId } = a.agent.start(a.session.id, '这个客户为什么评分较高？');
  await settled(a.agent, a.session.id);
  expect(a.store.run(runId)?.status).toBe('failed');
});

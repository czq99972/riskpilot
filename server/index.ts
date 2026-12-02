/** 服务入口：提供会话接口、运行控制和 SSE 事件流，并托管前端资源。 */

import { resolve, extname } from 'node:path';
import { z } from 'zod';
import { Store, openDatabase } from './db';
import { seed, DATA_LABEL } from './seed';
import { AgentService } from './agent';
import { CompatibleProvider, DemoProvider } from './provider';
import { modelBudget } from './harness/config';

const store = new Store(openDatabase());

store.recover();
seed(store.db);

const live = !!(process.env.LLM_BASE_URL && process.env.LLM_API_KEY && process.env.LLM_MODEL);

const agent = new AgentService(
  store,
  live
    ? new CompatibleProvider(
        process.env.LLM_BASE_URL!,
        process.env.LLM_API_KEY!,
        process.env.LLM_MODEL!,
      )
    : new DemoProvider(),
  modelBudget(process.env),
);

const port = Number(process.env.PORT || 4317);

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

const bodySchema = z.object({ content: z.string().trim().min(1).max(10000) }).strict();

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);

    const path = url.pathname;

    if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
      return json({ error: '非法主机' }, 403);
    }
    const origin = req.headers.get('origin');

    if (origin && origin !== url.origin) {
      return json({ error: '不允许跨站请求' }, 403);
    }
    try {
      if (path === '/api/config') {
        return json({
          mode: live ? 'live' : 'demo',
          model: live ? process.env.LLM_MODEL : '离线演示',
          dataLabel: DATA_LABEL,
          harnessVersion: 1,
          contextBudget: {
            window: agent.harness.config.contextTokens,
            outputReserve: agent.harness.config.outputReserveTokens,
            input: agent.harness.config.contextTokens - agent.harness.config.outputReserveTokens,
            estimator: 'utf8-bytes/2 (approximate)',
          },
        });
      }
      if (path === '/api/sessions') {
        if (req.method === 'GET') {
          return json(store.sessions());
        }
        if (req.method === 'POST') {
          return json(store.createSession(), 201);
        }
      }

      const sessionMatch =
        /^\/api\/sessions\/([^/]+)(?:\/(messages|stop|export|queue|resume))?$/.exec(path);

      if (sessionMatch) {
        const [, id, action] = sessionMatch;

        if (!store.session(id)) {
          return json({ error: '对话不存在' }, 404);
        }
        if (action === 'messages' && req.method === 'POST') {
          const { content } = bodySchema.parse(await req.json());

          if (agent.active.has(id)) {
            return json({ error: '本对话正在运行，请先停止或等待完成。' }, 409);
          }
          return json(agent.start(id, content), 202);
        }

        if (action === 'queue') {
          if (req.method === 'POST') {
            const { content, kind } = z
              .object({
                content: z.string().trim().min(1).max(10000),
                kind: z.enum(['steering', 'follow_up']),
              })
              .strict()
              .parse(await req.json());

            try {
              return json(agent.enqueue(id, content, kind), 202);
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : '入队失败' }, 409);
            }
          }

          if (req.method === 'DELETE') {
            const { queueId } = z
              .object({ queueId: z.string().uuid() })
              .strict()
              .parse(await req.json());

            agent.cancelQueued(id, queueId);

            return json({ ok: true });
          }
        }

        if (action === 'resume' && req.method === 'POST') {
          const { runId } = z
            .object({ runId: z.string().uuid() })
            .strict()
            .parse(await req.json());

          try {
            return json(agent.resume(id, runId), 202);
          } catch (e) {
            return json({ error: e instanceof Error ? e.message : '恢复失败' }, 409);
          }
        }

        if (action === 'stop' && req.method === 'POST') {
          agent.stop(id);

          return json({ ok: true });
        }

        if (action === 'export' && req.method === 'GET') {
          return new Response(JSON.stringify(store.detail(id), null, 2), {
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Disposition': `attachment; filename="riskpilot-${id}.json"`,
            },
          });
        }
        if (!action && req.method === 'GET') {
          return json(store.detail(id));
        }
        if (!action && req.method === 'PATCH') {
          const { title } = z
            .object({ title: z.string().trim().min(1).max(80) })
            .strict()
            .parse(await req.json());

          store.rename(id, title);

          return json(store.session(id));
        }

        if (!action && req.method === 'DELETE') {
          if (agent.active.has(id)) {
            return json({ error: '请先停止当前生成再删除对话。' }, 409);
          }
          store.delete(id);

          return json({ ok: true });
        }
      }

      const events = /^\/api\/runs\/([^/]+)\/events$/.exec(path);

      if (events && req.method === 'GET') {
        const id = events[1];

        if (!store.run(id)) {
          return json({ error: '运行记录不存在' }, 404);
        }
        let after = Number(req.headers.get('last-event-id') || url.searchParams.get('after') || 0);

        if (!Number.isSafeInteger(after) || after < 0) {
          after = 0;
        }
        let closed = false;

        const encoder = new TextEncoder();

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              let ticks = 0;

              while (!closed && !req.signal.aborted) {
                const rows = store.events(id, after);

                for (const row of rows) {
                  controller.enqueue(
                    encoder.encode(
                      `id: ${row.seq}\nevent: ${row.type}\ndata: ${JSON.stringify(row.data)}\n\n`,
                    ),
                  );
                  after = row.seq;
                }

                const run = store.run(id);

                if (rows.length < 250 && (!run || run.status !== 'running')) {
                  controller.enqueue(encoder.encode('event: settled\ndata: {}\n\n'));

                  break;
                }

                if (++ticks % 40 === 0) {
                  controller.enqueue(encoder.encode(': heartbeat\n\n'));
                }
                await Bun.sleep(150);
              }
            } catch {
            } finally {
              if (!closed) {
                closed = true;

                try {
                  controller.close();
                } catch {}
              }
            }
          },
          cancel() {
            closed = true;
          },
        });

        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      if (path.startsWith('/api/')) {
        return json({ error: '接口不存在' }, 404);
      }
      if (req.method !== 'GET') {
        return json({ error: '不支持的请求' }, 405);
      }
      const asset = resolve('dist', path === '/' ? 'index.html' : '.' + path);

      if (!asset.startsWith(resolve('dist') + '/')) {
        return json({ error: '无效路径' }, 400);
      }
      const file = Bun.file(asset);

      if (!(await file.exists())) {
        return json({ error: '页面不存在' }, 404);
      }
      return new Response(file, {
        headers: {
          'Content-Type':
            (
              {
                html: 'text/html; charset=utf-8',
                js: 'text/javascript; charset=utf-8',
                css: 'text/css; charset=utf-8',
              } as Record<string, string>
            )[extname(asset).slice(1)] || 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return json({ error: '输入格式不正确', details: error.issues.map((i) => i.message) }, 400);
      }
      console.error('Request failed:', error instanceof Error ? error.message : 'unknown');

      return json({ error: '本地服务处理失败，请重试。' }, 500);
    }
  },
});

console.log(
  `RiskPilot: http://localhost:${server.port} (${live ? 'live model' : 'offline demo'}, local SQLite)`,
);
process.on('SIGINT', () => {
  for (const id of agent.active.keys()) {
    agent.stop(id);
  }
  server.stop();
  process.exit(0);
});

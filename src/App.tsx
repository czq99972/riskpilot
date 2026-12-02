/** 页面协调层：管理当前会话、请求状态和用户操作，将展示交给独立组件。 */

import { MessageComposer } from './components/MessageComposer';
import { api } from './lib/api';
import { useRunEvents } from './hooks/useRunEvents';
import { MessageCard } from './components/MessageCard';
import { SessionSidebar } from './components/SessionSidebar';
import React, { useEffect, useState } from 'react';
import type { Config, Detail, Session } from '../shared/types';

export function App() {
  const [config, setConfig] = useState<Config | null>(null);

  const [sessions, setSessions] = useState<Session[]>([]);

  const [id, setId] = useState<string | null>(null);

  const [detail, setDetail] = useState<Detail | null>(null);

  const [input, setInput] = useState('');

  const [error, setError] = useState('');

  const [sending, setSending] = useState(false);

  const [queueMode, setQueueMode] = useState<'steering' | 'follow_up'>('steering');

  const [activity, setActivity] = useState('');

  const activeRunId =
    detail?.session.id === id ? detail.runs.find((run) => run.status === 'running')?.id : undefined;

  const busy = !!activeRunId;

  const report = (e: unknown) => setError(e instanceof Error ? e.message : '请求失败');

  const refreshSessions = () => api<Session[]>('/api/sessions').then(setSessions);

  useEffect(() => {
    api<Config>('/api/config').then(setConfig).catch(report);
    refreshSessions().catch(report);
  }, []);
  useEffect(() => {
    setDetail(null);

    if (!id) {
      return;
    }
    let disposed = false;

    api<Detail>(`/api/sessions/${id}`)
      .then((data) => {
        if (!disposed) {
          setDetail((current) => (current?.session.id === id ? current : data));
        }
      })
      .catch((e) => {
        if (!disposed) {
          report(e);
        }
      });

    return () => {
      disposed = true;
    };
  }, [id]);
  useRunEvents({ id, activeRunId, detail, setDetail, setActivity, report, refreshSessions });

  async function send(event: React.FormEvent) {
    event.preventDefault();

    if (!input.trim() || sending) {
      return;
    }
    setSending(true);
    setError('');

    try {
      let sessionId = id;

      if (!sessionId) {
        const session = await api<Session>('/api/sessions', { method: 'POST' });

        sessionId = session.id;
        setId(sessionId);
      }

      await api(`/api/sessions/${sessionId}/${busy ? 'queue' : 'messages'}`, {
        method: 'POST',
        body: JSON.stringify(
          busy ? { content: input.trim(), kind: queueMode } : { content: input.trim() },
        ),
      });
      setInput('');
      setDetail(await api<Detail>(`/api/sessions/${sessionId}`));
      await refreshSessions();
    } catch (e) {
      report(e);
    } finally {
      setSending(false);
    }
  }

  function cancelQueued(queueId: string) {
    api(`/api/sessions/${id}/queue`, { method: 'DELETE', body: JSON.stringify({ queueId }) })
      .then(() => api<Detail>(`/api/sessions/${id}`))
      .then(setDetail)
      .catch(report);
  }

  function resumeRun(runId: string) {
    api(`/api/sessions/${id}/resume`, { method: 'POST', body: JSON.stringify({ runId }) })
      .then(() => api<Detail>(`/api/sessions/${id}`))
      .then(setDetail)
      .catch(report);
  }

  return (
    <div className="app">
      <SessionSidebar
        sessions={sessions}
        id={id}
        onNew={() => {
          setId(null);
          setDetail(null);
          setError('');
          setInput('');
        }}
        onSelect={(selectedId) => {
          setId(selectedId);
          setError('');
        }}
      />
      <main>
        <header>
          <div>
            <strong>临时用电风险调查</strong>
            <small>{config?.dataLabel || '正在连接本地服务…'}</small>
          </div>
          <span className="badge">
            {config?.mode === 'live' ? `模型 · ${config.model}` : '离线演示'}
          </span>
          {id && <a href={`/api/sessions/${id}/export`}>导出</a>}
        </header>
        <section className="conversation">
          {!detail?.messages.length ? (
            <div className="welcome">
              <div className="symbol">◈</div>
              <h1>从一条线索，开始调查</h1>
              <p>核对规则口径、追踪异常趋势，关联客户证据与核查工单。</p>
              <button
                className="example"
                onClick={() => setInput('甲市2026年10月临时用电异常为什么上升？')}
              >
                甲市2026年10月临时用电异常为什么上升？ ↗
              </button>
              <small>演示数据覆盖甲市至戊市，2026 年 8–10 月</small>
            </div>
          ) : (
            detail.messages.map((message) => (
              <MessageCard
                key={message.id}
                message={message}
                detail={detail}
                busy={busy}
                onResume={resumeRun}
              />
            ))
          )}
        </section>
        <MessageComposer
          busy={busy}
          activity={activity}
          queue={detail?.queue}
          error={error}
          input={input}
          sending={sending}
          ready={!id || !!detail}
          queueMode={queueMode}
          onSend={send}
          onInputChange={setInput}
          onQueueModeChange={setQueueMode}
          onStop={() => api(`/api/sessions/${id}/stop`, { method: 'POST' }).catch(report)}
          onCancelQueued={cancelQueued}
        />
      </main>
    </div>
  );
}

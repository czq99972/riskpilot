/** 调查输入区：通过回调提交问题、补充指令和追问，不直接执行网络请求。 */

import type { FormEvent } from 'react';
import type { Detail } from '../../shared/types';

interface MessageComposerProps {
  busy: boolean;
  activity: string;
  queue: Detail['queue'];
  error: string;
  input: string;
  sending: boolean;
  ready: boolean;
  queueMode: 'steering' | 'follow_up';
  onSend: (event: FormEvent) => void;
  onInputChange: (value: string) => void;
  onQueueModeChange: (mode: 'steering' | 'follow_up') => void;
  onStop: () => void;
  onCancelQueued: (id: string) => void;
}

export function MessageComposer({
  busy,
  activity,
  queue,
  error,
  input,
  sending,
  ready,
  queueMode,
  onSend,
  onInputChange,
  onQueueModeChange,
  onStop,
  onCancelQueued,
}: MessageComposerProps) {
  return (
    <div className="composer">
      {busy && <small role="status">{activity || '正在调查…'}</small>}
      {queue?.map((q) => (
        <div className="queued" key={q.id}>
          {q.kind === 'steering' ? '补充指令' : '后续任务'}：{q.content}
          <button onClick={() => onCancelQueued(q.id)}>取消</button>
        </div>
      ))}
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      <form onSubmit={onSend}>
        <textarea
          aria-label="调查问题"
          value={input}
          onChange={(e) => onInputChange(e.target.value)}
          placeholder="描述你的问题，注明地区与月份…"
          maxLength={10000}
          rows={3}
        />
        <div className="actions">
          <small>基于模拟业务数据进行调查</small>
          {busy ? (
            <>
              <select
                aria-label="发送方式"
                value={queueMode}
                onChange={(e) => onQueueModeChange(e.target.value as 'steering' | 'follow_up')}
              >
                <option value="steering">补充当前调查</option>
                <option value="follow_up">排队下一任务</option>
              </select>
              <button disabled={sending || !input.trim()}>发送</button>
              <button type="button" onClick={onStop}>
                停止生成
              </button>
            </>
          ) : (
            <button disabled={sending || !input.trim() || !ready}>
              {sending ? '提交中…' : '开始调查 ↑'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

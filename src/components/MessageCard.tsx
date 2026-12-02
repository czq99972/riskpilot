/** 消息展示：按调查计划、工具过程、最终回答的顺序渲染，支持失败后恢复。 */

import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Detail, Message } from '../../shared/types';

interface MessageCardProps {
  message: Message;
  detail: Detail;
  busy: boolean;
  onResume: (runId: string) => void;
}

export function MessageCard({ message, detail, busy, onResume }: MessageCardProps) {
  return (
    <article className={message.role}>
      <div className="role">{message.role === 'user' ? '你' : '◈ RiskPilot'}</div>
      {message.role === 'assistant' && !!detail.harness?.[message.runId]?.plan.length && (
        <ol className="plan">
          {detail.harness[message.runId].plan.map((p, i) => (
            <li key={i}>
              {p.status === 'completed' ? '✓' : p.status === 'in_progress' ? '◉' : '○'} {p.step}
            </li>
          ))}
        </ol>
      )}
      {message.role === 'assistant' &&
        detail.tools
          .filter((t) => t.runId === message.runId)
          .map((t) => (
            <details key={t.id}>
              <summary>
                {t.label} · {t.status}
              </summary>
              <pre>{JSON.stringify({ 参数: t.args, 结果: t.result }, null, 2)}</pre>
            </details>
          ))}
      <Markdown remarkPlugins={[remarkGfm]}>
        {message.content || (message.status === 'streaming' ? '正在调查…' : '本次未生成回复。')}
      </Markdown>
      {message.role === 'assistant' && detail.runs.find((r) => r.id === message.runId)?.error && (
        <div className="error">
          {detail.runs.find((r) => r.id === message.runId)?.error}
          {detail.harness?.[message.runId] && !busy && (
            <button onClick={() => onResume(message.runId)}>从检查点继续</button>
          )}
        </div>
      )}
    </article>
  );
}

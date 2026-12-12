import { useEffect, useRef, useState } from 'react';
import type { DesktopMessage, FileChangePreview } from '../../shared/desktop-api.js';
import { FileChanges } from './FileChanges.js';
import { MarkdownMessage } from './MarkdownMessage.js';
import { Icon } from './Icon.js';

export interface ToolActivity {
  callId: string;
  name: string;
  status: 'running' | 'done' | 'failed';
  detail?: string;
}

/** Live file edits stay in conversation order even after more tools run. */
export type ChatMessage = { id: string } & (DesktopMessage | { role: 'file-change'; changes: FileChangePreview[] });

export function ChatView(props: {
  messages: ChatMessage[];
  streamingText: string;
  tools: ToolActivity[];
  busy: boolean;
  error: string;
  notice: string;
  onSend(text: string): void;
  onStartTask(text: string): void;
  onCancel(): void;
}) {
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<'task' | 'chat'>('chat');
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && followLatestRef.current) element.scrollTop = element.scrollHeight;
  }, [props.messages, props.streamingText, props.tools]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    followLatestRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    setShowJumpToLatest(!followLatestRef.current);
  };

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    followLatestRef.current = true;
    setShowJumpToLatest(false);
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  };

  const submit = () => {
    const text = input.trim();
    if (!text || props.busy) return;
    if (mode === 'task') props.onStartTask(text);
    else props.onSend(text);
    setInput('');
  };

  return (
    <div className="chat-view">
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {props.messages.length === 0 && !props.busy && <div className="chat-empty"><div className="home-orbit"><Icon name="spark" /></div><h2>你想在这个项目里做什么？</h2><p>描述目标、问题或需要实现的功能。</p></div>}
        {props.messages.map((message) => message.role === 'file-change'
          ? <FileChanges key={message.id} changes={message.changes} />
          : <article className={`message ${message.role}-message`} key={message.id}>
          <div className={`message-avatar ${message.role === 'user' ? 'user-avatar' : 'assistant-avatar'}`}>{message.role === 'user' ? '你' : <Icon name="spark" />}</div>
          <div className="message-body"><div className="message-author">{message.role === 'user' ? '你' : 'ForgeX'}</div>
            <div className={message.role === 'user' ? 'user-bubble' : 'assistant-copy'}>{message.role === 'assistant' ? <MarkdownMessage content={message.content} /> : message.content}</div>
          </div>
        </article>)}
        {props.streamingText && <article className="message assistant-message"><div className="message-avatar assistant-avatar"><Icon name="spark" /></div><div className="message-body"><div className="message-author">ForgeX</div><div className="assistant-copy"><MarkdownMessage content={props.streamingText} /><span className="cursor-block">▍</span></div></div></article>}
        {props.tools.length > 0 && <section className="activity-block" aria-label="本轮工具活动">
          <div className="activity-heading"><span className="activity-icon"><Icon name="terminal" /></span><strong>执行活动</strong>
            {props.busy && <span className="activity-live"><i />进行中</span>}
          </div>
          <div className="activity-content">{props.tools.slice(-5).map((tool) => <div className={`tool-activity ${tool.status}`} key={tool.callId}>
            <span className={`tool-pulse ${tool.status}`} />{tool.name}
            {tool.detail && <span className="tool-detail" title={tool.detail}>{tool.detail}</span>}
            <span>{tool.status === 'running' ? '运行中' : tool.status === 'done' ? '已完成' : '失败'}</span>
          </div>)}</div>
        </section>}
      </div>
      {showJumpToLatest && <button className="jump-to-latest" onClick={jumpToLatest}>↓ 最新消息</button>}
      <div className="composer-area">
        {props.error && <div className="inline-error banner-error">{props.error}</div>}
        {props.notice && <div className="chat-notice">{props.notice}</div>}
        <div className="composer">
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            placeholder="描述一个任务，或直接提问…"
            aria-label="描述任务或提问"
            rows={2}
          />
          <div className="composer-footer">
            <div className="composer-tools">
              <span className="composer-mode-label">发送到</span>
              <div className="mode-toggle" role="group" aria-label="发送模式">
                <button type="button" className={`mode-option ${mode === 'task' ? 'selected' : ''}`} aria-pressed={mode === 'task'} onClick={() => setMode('task')}>执行任务</button>
                <button type="button" className={`mode-option ${mode === 'chat' ? 'selected' : ''}`} aria-pressed={mode === 'chat'} onClick={() => setMode('chat')}>只聊天</button>
              </div>
            </div>
            {props.busy
              ? <button className="cancel-button" onClick={props.onCancel}>取消运行</button>
              : <button className="send-button" onClick={submit} disabled={!input.trim()} aria-label={mode === 'task' ? '生成任务计划' : '发送消息'}><Icon name="send" /></button>}
          </div>
        </div>
      </div>
    </div>
  );
}

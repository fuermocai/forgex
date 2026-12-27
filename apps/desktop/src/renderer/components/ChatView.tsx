import { useEffect, useRef, useState } from 'react';
import type { DesktopImageAttachment, DesktopMessage, FileChangePreview } from '../../shared/desktop-api.js';
import {
  ACCEPT_ATTR,
  MAX_ATTACHMENTS,
  imagePreviewUrl,
  isAcceptedImageType,
  normalizeImageFile,
} from '../image-attachment.js';
import { FileChanges } from './FileChanges.js';
import { MarkdownMessage } from './MarkdownMessage.js';
import { Icon } from './Icon.js';

/** Chat rows stay in conversation order. */
export type ChatMessage = { id: string } & (DesktopMessage | { role: 'file-change'; changes: FileChangePreview[] });

export function ChatView(props: {
  messages: ChatMessage[];
  streamingText: string;
  busy: boolean;
  error: string;
  notice: string;
  /** 返回 false 表示消息未被受理（如会话尚未就绪或正在运行），此时保留输入与图片 */
  onSend(text: string, images?: DesktopImageAttachment[]): boolean;
  onCancel(): void;
}) {
  const [input, setInput] = useState('');
  const [images, setImages] = useState<DesktopImageAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const preparingRef = useRef(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && followLatestRef.current) element.scrollTop = element.scrollHeight;
  }, [props.messages, props.streamingText]);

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
    if (props.busy || preparing) return;
    if (!text && images.length === 0) return;
    if (!props.onSend(text, images)) return;
    setInput('');
    setImages([]);
    setAttachmentError('');
  };

  const addFiles = async (files: File[]) => {
    if (props.busy || preparingRef.current) return;
    const imageFiles = files.filter((file) => isAcceptedImageType(file.type));
    if (imageFiles.length === 0) {
      setAttachmentError('仅支持 PNG / JPEG / WebP / GIF 图片');
      return;
    }
    const remaining = MAX_ATTACHMENTS - images.length;
    if (remaining <= 0) {
      setAttachmentError(`每轮最多添加 ${MAX_ATTACHMENTS} 张图片。`);
      return;
    }
    const acceptedFiles = imageFiles.slice(0, remaining);
    setAttachmentError('');
    preparingRef.current = true;
    setPreparing(true);
    try {
      const normalized: DesktopImageAttachment[] = [];
      for (const file of acceptedFiles) normalized.push(await normalizeImageFile(file));
      setImages((current) => [...current, ...normalized].slice(0, MAX_ATTACHMENTS));
      if (imageFiles.length > remaining) setAttachmentError(`每轮最多添加 ${MAX_ATTACHMENTS} 张图片，多余的已忽略。`);
    } catch (reason) {
      setAttachmentError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      preparingRef.current = false;
      setPreparing(false);
    }
  };

  const removeImage = (index: number) => {
    setImages((current) => current.filter((_, itemIndex) => itemIndex !== index));
    setAttachmentError('');
  };

  const canSubmit = !props.busy && !preparing && (input.trim().length > 0 || images.length > 0);

  return (
    <div className="chat-view">
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {props.messages.length === 0 && !props.busy && <div className="chat-empty"><div className="home-orbit"><Icon name="spark" /></div><h2>有什么想做的？</h2><p>可以继续提问。选择本机项目后，也能从这里发起任务并先确认计划。</p></div>}
        {props.messages.map((message) => {
          if (message.role === 'file-change') return <FileChanges key={message.id} changes={message.changes} />;
          const messageImages = message.role === 'user' ? message.images : undefined;
          return (
            <article className={`message ${message.role}-message`} key={message.id}>
              <div className={`message-avatar ${message.role === 'user' ? 'user-avatar' : 'assistant-avatar'}`}>{message.role === 'user' ? '你' : <Icon name="spark" />}</div>
              <div className="message-body"><div className="message-author">{message.role === 'user' ? '你' : 'ForgeX'}</div>
                <div className={message.role === 'user' ? 'user-bubble' : 'assistant-copy'}>
                  {messageImages && messageImages.length > 0 && <div className="message-images">{messageImages.map((image, imageIndex) => <img key={`${imageIndex}-${image.name ?? image.mimeType}`} src={imagePreviewUrl(image)} alt={image.name ?? `图片 ${imageIndex + 1}`} />)}</div>}
                  {message.role === 'assistant' ? <MarkdownMessage content={message.content} /> : message.content}
                </div>
              </div>
            </article>
          );
        })}
        {props.streamingText && <article className="message assistant-message"><div className="message-avatar assistant-avatar"><Icon name="spark" /></div><div className="message-body"><div className="message-author">ForgeX</div><div className="assistant-copy"><MarkdownMessage content={props.streamingText} /><span className="cursor-block">▍</span></div></div></article>}
      </div>
      {showJumpToLatest && <button className="jump-to-latest" onClick={jumpToLatest}>↓ 最新消息</button>}
      <div className="composer-area">
        {props.error && <div className="inline-error banner-error">{props.error}</div>}
        {attachmentError && <div className="inline-error banner-error">{attachmentError}</div>}
        {props.notice && <div className="chat-notice">{props.notice}</div>}
        <div
          className={`composer ${dragActive ? 'drag-active' : ''}`}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              setDragActive(true);
            }
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragActive(false);
            const files = Array.from(event.dataTransfer.files);
            if (files.length > 0) void addFiles(files);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPT_ATTR}
            multiple
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = '';
              if (files.length > 0) void addFiles(files);
            }}
          />
          {images.length > 0 && <div className="composer-attachments">{images.map((image, index) => (
            <div className="composer-attachment" key={`${index}-${image.name ?? image.mimeType}`}>
              <img src={imagePreviewUrl(image)} alt={image.name ?? `图片 ${index + 1}`} />
              <button type="button" onClick={() => removeImage(index)} disabled={props.busy} aria-label={`移除图片 ${index + 1}`}>×</button>
            </div>
          ))}</div>}
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onPaste={(event) => {
              const files: File[] = [];
              for (const item of Array.from(event.clipboardData.items)) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                  const file = item.getAsFile();
                  if (file) files.push(file);
                }
              }
              if (files.length > 0) {
                event.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            placeholder="输入问题或描述要完成的事…"
            aria-label="消息或任务内容"
            rows={2}
          />
          <div className="composer-footer">
            <div className="composer-tools">
              <button
                type="button"
                className="attach-button"
                onClick={() => fileInputRef.current?.click()}
                disabled={props.busy || preparing}
                title="添加图片（也可粘贴或拖拽）"
              >{preparing ? '处理中…' : '＋ 图片'}</button>
            </div>
            {props.busy
              ? <button className="cancel-button" onClick={props.onCancel}>取消运行</button>
              : <button className="send-button icon-send-button" onClick={submit} disabled={!canSubmit} aria-label="发送消息"><Icon name="send" /></button>}
          </div>
        </div>
      </div>
    </div>
  );
}

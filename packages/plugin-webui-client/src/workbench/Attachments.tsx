import { IMAGE_PROXY_HEADER } from '@aalis/api-webui';
import { decodeUtf8Text } from '@aalis/util-file-signature';
import { FileText } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { Disclosure } from '../components/Disclosure';
import { Picture, PictureMissing } from '../components/Picture';
import { download } from '../download';
import { tr } from '../language';
import { Markdown } from '../markdown/Markdown';
import { isWebUrl, mediaUrl } from '../media';
import { isRecord } from '../rest';
import type { Item } from './live-session';
import './Attachments.css';

// 条目里的附件（提问、回复与通知带的附件同一种画法）：图片、音频、视频按媒体地址取，外站图片经图片代理；
// 其余是一行图标、名字与类型，有句柄的点开时弹框、取来按内容判：文本在对话框里预览，不是文本的与太大的关掉对话框、直接下载；
// 网址的链到网址，没有句柄的只写名字。带描述的附件下面一行折叠（描述用了存下的写明），点开是描述，开合随时间线的折叠

type Attachment = Item<'user-message'>['attachments'][number];

/** 内容判不出是不是 Markdown：名字只决定预览怎么渲染（这两种渲染出来、别的原样），不决定能不能预览 */
const MARKDOWN_TYPES = new Set(['md', 'markdown']);
/** 预览最多读这么大，再大的不读完、直接下载 */
const PREVIEW_LIMIT = 512 * 1024;

const extensionOf = (name: string) => {
  const at = name.lastIndexOf('.');
  return at > 0 ? name.slice(at + 1).toLowerCase() : '';
};

interface AttachmentsProps {
  attachments: readonly Attachment[];
  sessionId: string;
  /** 所在条目：描述的开合按「条目/attachment/下标」记在时间线的折叠里 */
  itemId: string;
  fold: { isOpen(key: string): boolean; toggle(key: string): void };
}

export function Attachments({ attachments, sessionId, itemId, fold }: AttachmentsProps) {
  if (attachments.length === 0) return null;
  return (
    <div className="attachments">
      {attachments.map((attachment, index) => {
        // 附件随条目整份替换，不会重排
        const view = <AttachmentView key={index} attachment={attachment} sessionId={sessionId} />;
        if (!attachment.description) return view;
        const key = `${itemId}/attachment/${index}`;
        const open = fold.isOpen(key);
        return (
          <div key={index} className="attachment-described">
            {view}
            <Disclosure expanded={open} onToggle={() => fold.toggle(key)}>
              {tr(attachment.descriptionReused ? 'attachmentDescriptionReused' : 'attachmentDescription')}
            </Disclosure>
            {open && <p className="attachment-description">{attachment.description}</p>}
          </div>
        );
      })}
    </div>
  );
}

function AttachmentView({ attachment, sessionId }: { attachment: Attachment; sessionId: string }) {
  const { kind, src, name } = attachment;
  const media = src === undefined ? undefined : mediaUrl(src);
  if (kind === 'image' && media) return <Picture className="attachment-image" src={media} alt={name ?? tr('image')} />;
  if (kind === 'image' && src !== undefined && isWebUrl(src)) {
    return <WebPicture key={src} src={src} alt={name ?? tr('image')} />;
  }
  // biome-ignore lint/a11y/useMediaCaption: 会话里收发的音视频没有字幕文件可配
  if (kind === 'audio' && media) return <audio className="attachment-media" controls src={media} />;
  // biome-ignore lint/a11y/useMediaCaption: 同上
  if (kind === 'video' && media) return <video className="attachment-media" controls src={media} />;
  if (kind === 'file' && src !== undefined && !isWebUrl(src)) {
    return (
      <FileAttachment
        name={name ?? tr('file')}
        href={`/api/session-file?${new URLSearchParams({ sessionId, handle: src })}`}
      />
    );
  }
  if (src !== undefined && isWebUrl(src)) {
    return (
      <a className="attachment-file" href={src} target="_blank" rel="noopener noreferrer">
        <FileLine name={name ?? src} />
      </a>
    );
  }
  return (
    <span className="attachment-file">
      <FileLine name={name ?? src ?? tr('attachment')} />
    </span>
  );
}

/**
 * 外站图片：图片代理要带请求头，<img> 自己带不了，由这里取回来做成对象地址。进了视野才取（同别的图片的 loading="lazy"），
 * 卸下时停下没取完的、释放取回来的
 */
function WebPicture({ src, alt }: { src: string; alt: string }) {
  const image = useRef<HTMLImageElement>(null);
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let made: string | undefined;
    const load = async () => {
      const response = await fetch(`/api/proxy/image?${new URLSearchParams({ url: src })}`, {
        headers: { [IMAGE_PROXY_HEADER]: '1' },
        signal,
      });
      if (!response.ok) throw new Error(String(response.status));
      const blob = await response.blob();
      if (signal.aborted) return;
      made = URL.createObjectURL(blob);
      setUrl(made);
    };
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      load().catch(() => setFailed(true));
    });
    observer.observe(image.current!);
    return () => {
      observer.disconnect();
      controller.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [src]);
  if (failed) return <PictureMissing alt={alt} />;
  return <img ref={image} className="attachment-image" src={url} alt={alt} onError={() => setFailed(true)} />;
}

/** 一行：图标、名字与类型（扩展名，没有时写「文件」） */
function FileLine({ name }: { name: string }) {
  const extension = extensionOf(name);
  return (
    <>
      <FileText aria-hidden />
      <span className="attachment-name">{name}</span>
      <span className="attachment-type">{extension ? extension.toUpperCase() : tr('file')}</span>
    </>
  );
}

/** 点开时取到的：文本，或该直接下载的（不是文本的带着读到的字节，太大的没读完、按句柄下载） */
type Opened = { text: string } | { download: Blob | undefined };

/**
 * 取来按内容判：取不到的写服务端给的原因；超过上限的不读完；读到的字节按 UTF-8 解得开、不含 NUL 的是文本，与文件读取
 * 同一个判定
 */
async function openFile(href: string, signal: AbortSignal): Promise<Opened> {
  const response = await fetch(href, { signal });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    throw new Error(
      isRecord(body) && typeof body.error === 'string' ? body.error : tr('fileStatus', { status: response.status }),
    );
  }
  if (!(Number(response.headers.get('Content-Length')) <= PREVIEW_LIMIT)) {
    await response.body?.cancel();
    return { download: undefined };
  }
  const reader = response.body?.getReader();
  const buffer = new Uint8Array(PREVIEW_LIMIT);
  let length = 0;
  while (reader) {
    const { value, done } = await reader.read();
    if (done) break;
    if (length + value.byteLength > buffer.length) {
      await reader.cancel();
      return { download: undefined };
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  const bytes = buffer.subarray(0, length);
  const text = decodeUtf8Text(bytes);
  return text === null ? { download: new Blob([bytes]) } : { text };
}

function FileAttachment({ name, href }: { name: string; href: string }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button type="button" className="attachment-file" onClick={() => setOpen(true)}>
        <FileLine name={name} />
      </button>
      {open && <FilePreview key={href} name={name} href={href} onClose={close} />}
    </>
  );
}

/** 开着就在取：读到文本就显示，不是文本的与太大的关掉自己、直接下载，取不到写原因；关掉或卸下（如切走会话）时停下这次读取 */
function FilePreview({ name, href, onClose }: { name: string; href: string; onClose(): void }) {
  const [shown, setShown] = useState<{ text: string } | { error: string }>();
  useEffect(() => {
    const controller = new AbortController();
    openFile(href, controller.signal).then(
      opened => {
        if (controller.signal.aborted) return;
        if ('text' in opened) {
          setShown(opened);
          return;
        }
        onClose();
        download(opened.download ?? href, name);
      },
      (err: Error) => {
        if (!controller.signal.aborted) setShown({ error: err.message });
      },
    );
    return () => controller.abort();
  }, [href, name, onClose]);
  let body: ReactNode = <p>{tr('reading')}</p>;
  if (shown && 'error' in shown) body = <p role="alert">{shown.error}</p>;
  else if (shown && MARKDOWN_TYPES.has(extensionOf(name))) body = <Markdown text={shown.text} />;
  else if (shown) body = <pre className="attachment-preview">{shown.text}</pre>;
  return (
    <Dialog
      open
      title={name}
      size="form"
      onClose={onClose}
      footer={
        <>
          <a className="button" href={href} download={name}>
            {tr('download')}
          </a>
          <Button data-autofocus onClick={onClose}>
            {tr('close')}
          </Button>
        </>
      }
    >
      {body}
    </Dialog>
  );
}

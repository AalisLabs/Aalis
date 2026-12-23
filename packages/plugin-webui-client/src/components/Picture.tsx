import { ImageOff } from 'lucide-react';
import { useState } from 'react';
import { tr } from '../language';
import './Picture.css';

/** 图片取不到时的占位：图标加「图片取不到」，读屏名字是替代文字 */
export function PictureMissing({ alt }: { alt: string }) {
  return (
    <span className="picture-missing" role="img" aria-label={tr('pictureMissingLabel', { alt })}>
      <ImageOff aria-hidden />
      {tr('pictureMissing')}
    </span>
  );
}

/** 一张图片：取不到时换成占位，不留破图。地址换了重新取 */
export function Picture({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const [failed, setFailed] = useState<string>();
  if (failed === src) return <PictureMissing alt={alt} />;
  if (failed !== undefined) setFailed(undefined);
  return <img key={src} className={className} src={src} alt={alt} loading="lazy" onError={() => setFailed(src)} />;
}

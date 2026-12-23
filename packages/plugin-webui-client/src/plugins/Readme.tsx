import { useReducer } from 'react';
import { FetchError } from '../components/FetchError';
import { StatusText } from '../components/StatusText';
import { tr } from '../language';
import { Markdown } from '../markdown/Markdown';
import { useJson } from '../rest';
import { useHost } from './list';

// 包的说明：包里带的 README。市场的详情取所选的那一版，插件详情取本机装着的这份

/** 取一个包的说明；不给 version 时取本机这份，query 为 undefined 时不取 */
export function useReadme(query: { name: string } | { name: string; version: string } | undefined) {
  const [retries, retry] = useReducer((n: number) => n + 1, 0);
  const path = query && `/api/marketplace/readme?${new URLSearchParams(query)}`;
  return { ...useJson<'GET /api/marketplace/readme'>(path, retries), retry };
}

/** 说明的正文；level 是正文里最高一级标题的级数 */
export function Readme({ readme, level }: { readme: ReturnType<typeof useReadme>; level: number }) {
  const { value, error, retry } = readme;
  const host = useHost();
  return (
    <>
      {error && (
        <FetchError what={tr('readme')} error={error} retry={retry} stale={value !== undefined} source={host} />
      )}
      {!value && !error && (
        <p role="status">
          <StatusText state="running">{tr('loading')}</StatusText>
        </p>
      )}
      {value &&
        (value.markdown?.trim() ? (
          <Markdown text={value.markdown} article={level} />
        ) : (
          <p className="page-empty">{tr('readmeMissing')}</p>
        ))}
      {value?.truncated && <p className="page-empty">{tr('readmeTruncated')}</p>}
    </>
  );
}

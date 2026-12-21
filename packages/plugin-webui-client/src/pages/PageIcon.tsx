import { lazy, Suspense } from 'react';

// 插件页面的图标：只按 lucide 图标名查，没写或不认识的用通用图标。图标名到图标的对照表有近两千项，单独成块，
// 用到页面图标时才加载，取不到（网络断了，或换了前端之后旧的块已不在）时只占住位置、界面其余部分照常；每个图标也是用到时
// 才加载

const IconByName = lazy(() =>
  import('./IconByName').then(
    module => ({ default: module.IconByName }),
    () => ({ default: IconPending }),
  ),
);

/** 加载出来之前与取不到时占住图标的位置 */
export const IconPending = () => <svg className="lucide" aria-hidden />;

export function PageIcon({ name }: { name?: string }) {
  return (
    <Suspense fallback={<IconPending />}>
      <IconByName name={name} />
    </Suspense>
  );
}

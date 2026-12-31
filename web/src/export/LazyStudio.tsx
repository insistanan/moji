import { lazy, Suspense, type ComponentProps } from 'react';

const Studio = lazy(() => import('./ExportStudio.tsx').then(({ ExportStudio }) => ({ default: ExportStudio })));

export function LazyStudio(props: ComponentProps<typeof Studio>) {
  return (
    <Suspense fallback={<p role="status">正在打开网页设计…</p>}>
      <Studio key={props.exportId} {...props} />
    </Suspense>
  );
}

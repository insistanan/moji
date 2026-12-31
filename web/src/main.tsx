import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { App } from './App.tsx';
import { lazy, Suspense } from 'react';
import './styles/index.css';

// 仅开发与验收入口：?story-samples 打开手写样张，不进入正常产品流程。
const StorySamples =
  import.meta.env.DEV && new URLSearchParams(location.search).has('story-samples')
    ? lazy(() => import('./export/StorySamples.tsx').then(({ StorySamples }) => ({ default: StorySamples })))
    : null;

createRoot(document.getElementById('root')!).render(
  <MotionConfig reducedMotion="user">
    {StorySamples ? (
      <Suspense fallback={null}>
        <StorySamples
          close={() => {
            const url = new URL(location.href);
            url.searchParams.delete('story-samples');
            history.replaceState(null, '', url);
            location.reload();
          }}
        />
      </Suspense>
    ) : (
      <App />
    )}
  </MotionConfig>
);

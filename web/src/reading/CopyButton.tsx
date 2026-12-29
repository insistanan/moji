import { useEffect, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import { copyPictures } from './Pictures.tsx';

export function CopyButton({
  text,
  images,
  label = '复制',
  className,
  compact = false,
}: {
  text: string;
  images?: string[];
  label?: string;
  className?: string;
  compact?: boolean;
}) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  useEffect(() => {
    if (status === 'ready') return;
    const timer = window.setTimeout(() => setStatus('ready'), 1900);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      if (!text && images?.length) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': copyPictures(images) })]);
      } else await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  }
  const feedback = status === 'failed' ? '复制失败' : status === 'copied' ? '已复制' : label;
  return (
    <button
      type="button"
      onClick={copy}
      className={className}
      aria-live="polite"
      data-copy={status}
      aria-label={feedback}
      title={compact ? feedback : undefined}
    >
      {status === 'copied' ? <Check /> : status === 'failed' ? <X /> : <Copy />}
      {compact && status === 'copied' ? label : feedback}
    </button>
  );
}

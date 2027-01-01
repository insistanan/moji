import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Check, ChevronDown } from 'lucide-react';
import type { ChatChoice } from '@shared/settings/model.ts';
import type { Settings } from '@shared/settings/channels.ts';

interface Props {
  settings?: Settings;
  disabled: boolean;
  select: (value: ChatChoice) => void;
  connect: () => void;
}

export function ModelPicker({ settings, disabled, select, connect }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const current = settings?.chat;
  const visible = open && !!current && !disabled;
  const channel = settings?.chatChannels.find((c) => c.id === current?.channelId);
  const label = channel && current ? `${channel.name} · ${current.model}` : (current?.model ?? '连接模型');
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (!visible) {
      setOpen(false);
      return;
    }
    const button = trigger.current!;
    const panel = menu.current!;
    function place() {
      const rect = button.getBoundingClientRect();
      const above = rect.top >= Math.min(260, window.innerHeight - rect.bottom);
      const room = above ? rect.top : window.innerHeight - rect.bottom;
      panel.style.right = `${Math.max(10, Math.min(window.innerWidth - rect.right, window.innerWidth - panel.offsetWidth - 10))}px`;
      panel.style.maxHeight = `${Math.min(340, room - 20)}px`;
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 8}px` : 'auto';
      panel.style.top = above ? 'auto' : `${rect.bottom + 8}px`;
      panel.style.transformOrigin = above ? 'bottom right' : 'top right';
    }
    function dismiss(event: Event) {
      if (!panel.contains(event.target as Node) && !button.contains(event.target as Node)) setOpen(false);
    }
    place();
    const checked = panel.querySelector<HTMLButtonElement>('[aria-checked=true]');
    checked?.focus({ preventScroll: true });
    checked?.scrollIntoView({ block: 'nearest' });
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [visible]);

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="model"
        title={label}
        disabled={disabled}
        aria-label={current ? `切换模型，当前 ${label}` : label}
        aria-haspopup={current ? 'menu' : 'dialog'}
        aria-expanded={visible}
        onClick={() => (current ? setOpen(!open) : connect())}
      >
        <span>{current?.model ?? '连接模型'}</span>
        <ChevronDown />
      </button>
      {createPortal(
        <AnimatePresence>
          {visible && (
            <motion.div
              className="model-picker"
              ref={menu}
              role="menu"
              aria-label="切换模型"
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.98, pointerEvents: 'none' }}
              transition={{ duration: 0.15 }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  close();
                  return;
                }
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
                e.preventDefault();
                const buttons = Array.from(e.currentTarget.querySelectorAll('button'));
                const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                const next =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? buttons.length - 1
                      : index + (e.key === 'ArrowDown' ? 1 : -1);
                buttons[(next + buttons.length) % buttons.length].focus();
              }}
            >
              {settings?.chatChannels.map((c) => (
                <div key={c.id} role="group" aria-label={c.name}>
                  <small>{c.name}</small>
                  {c.models.map((model) => {
                    const checked = current?.channelId === c.id && current.model === model;
                    return (
                      <button
                        type="button"
                        role="menuitemradio"
                        key={model}
                        aria-checked={checked}
                        tabIndex={checked ? 0 : -1}
                        onClick={() => {
                          close();
                          if (!checked) select({ channelId: c.id, model });
                        }}
                      >
                        <span>{model}</span>
                        {checked && <Check />}
                      </button>
                    );
                  })}
                </div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}

import { ArrowRight } from 'lucide-react';
import { useId } from 'react';
import { serviceUrl } from '../../../shared/urls.ts';

export function parseAddress(value: string) {
  const address = serviceUrl(value);
  if (!address) throw new Error('请填写不含参数和密钥的 HTTP(S) 地址。');
  return address;
}

interface EntryModeProps {
  quick: boolean;
  busy: boolean;
  onChange: (quick: boolean) => void;
}

export function EntryMode({ quick, busy, onChange }: EntryModeProps) {
  return (
    <div className="entry-mode" role="group" aria-label="填写方式">
      <button type="button" disabled={busy} aria-pressed={quick} onClick={() => onChange(true)}>
        快速粘贴
      </button>
      <button type="button" disabled={busy} aria-pressed={!quick} onClick={() => onChange(false)}>
        分别填写
      </button>
    </div>
  );
}

interface PasteFieldProps {
  value: string;
  placeholder: string;
  onChange: (text: string) => void;
  parse: (text: string) => void;
}

export function PasteField({ value, placeholder, onChange, parse }: PasteFieldProps) {
  const hint = useId();
  return (
    <div className="paste-field">
      <textarea
        className="quick"
        aria-label="粘贴连接信息"
        aria-describedby={hint}
        autoComplete="off"
        data-initial
        required
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text');
          if (!text.trim().includes('\n')) return;
          e.preventDefault();
          onChange(text);
          parse(text);
        }}
      />
      <small id={hint}>分行粘贴，自动识别</small>
    </div>
  );
}

interface SubmitProps {
  busy: boolean;
  quick: boolean;
  text: string;
  label: string;
}

export function ConnectionSubmit({ busy, quick, text, label }: SubmitProps) {
  return (
    <>
      <button className="primary" disabled={busy || (quick && !text.trim())}>
        {quick ? '识别信息' : busy ? '正在保存…' : label}
        <ArrowRight />
      </button>
      <small className="privacy">
        {quick ? '仅在此浏览器内识别，确认后再保存。' : '密钥将以明文保存在本机，请勿在共享设备上使用。'}
      </small>
    </>
  );
}

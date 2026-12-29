import { Undo2 } from 'lucide-react';
import type { UserMessage } from '../../../shared/contracts.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { AttachmentTray } from './AttachmentTray.tsx';

interface Props {
  message: UserMessage;
  disabled: boolean;
  close: () => void;
  confirm: () => void;
}
export function RewindDialog({ message, disabled, close, confirm }: Props) {
  return (
    <Dialog name="撤回到此处" close={close}>
      <h2>撤回到这条消息？</h2>
      <AttachmentTray images={message.images} />
      {message.text && <blockquote className="rewind-preview">{message.text}</blockquote>}
      <p className="rewind-description">
        这条消息及之后的内容将从当前对话中移除。消息内容会放回输入框，已有输入会保留。发送新消息前，可在 30 秒内撤销。
      </p>
      <div className="rewind-confirm">
        <button data-initial onClick={close}>
          取消
        </button>
        <button className="pill" disabled={disabled} onClick={confirm}>
          <Undo2 />
          确认撤回
        </button>
      </div>
    </Dialog>
  );
}

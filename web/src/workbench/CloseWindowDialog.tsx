import { Minus } from 'lucide-react';
import { Dialog } from '../ui/Dialog.tsx';

interface Props {
  draft: boolean;
  selection: boolean;
  generating: boolean;
  cancel: () => void;
  park: () => void;
  discard: () => void;
}

export function CloseWindowDialog({ draft, selection, generating, cancel, park, discard }: Props) {
  const content = draft ? '未发送的内容' : selection ? '当前选段' : '';
  const effects = [content && `丢弃${content}`, generating && '停止生成接力'].filter(Boolean);
  return (
    <Dialog name="关闭对话窗口" close={cancel}>
      <div className="window-choice">
        <h2>关闭这个窗口？</h2>
        <p>
          {effects.length ? `关闭会${effects.join('，并')}。` : '关闭窗口不会删除对话。'}
          {generating ? '收起后，接力会继续生成。' : content && '收起后可以回来继续编辑。'}
        </p>
        <div className="window-choice-actions">
          <button type="button" onClick={cancel}>取消</button>
          <button type="button" className="discard" onClick={discard}>
            {content ? '放弃并关闭' : generating ? '停止并关闭' : '关闭窗口'}
          </button>
          <button type="button" className="pill" data-initial onClick={park}>
            <Minus aria-hidden="true" />
            收起保留
          </button>
        </div>
      </div>
    </Dialog>
  );
}

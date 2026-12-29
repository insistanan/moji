import { ChevronRight, Globe2, Image, MessageCircle, ShieldCheck, Type } from 'lucide-react';
import type { Settings } from '../../../shared/contracts.ts';
import { fontName } from './Fonts.tsx';
import type { Kind } from '../../../shared/contracts.ts';

export type Panel = Kind | 'menu' | 'channels' | 'chatChannels' | 'approval' | 'font';

const titles = { chat: '对话模型', search: '联网搜索', image: '图片服务' };
const icons = { chat: MessageCircle, search: Globe2, image: Image };

export function SettingsMenu({ settings, go }: { settings: Settings; go: (panel: Panel) => void }) {
  const list = settings.channels;
  const approval = settings.autoApprove;
  const enabled = [approval.search && '搜索', approval.image && '图片'].filter(Boolean).join('、');
  return (
    <>
      <h2>设置</h2>
      {(['chat', 'search', 'image'] as const).map((kind) => {
        const Icon = icons[kind];
        const status = kind === 'search' ? (list.length ? `${list.length} 个渠道` : null) : settings[kind]?.model;
        return (
          <button
            key={kind}
            className="row"
            onClick={() => go(kind === 'chat' ? 'chatChannels' : kind === 'search' && list.length ? 'channels' : kind)}
          >
            <Icon />
            {titles[kind]}
            <small>{status || '未配置'}</small>
            <ChevronRight />
          </button>
        );
      })}
      <button className="row" onClick={() => go('approval')}>
        <ShieldCheck />
        自动通过<small>{enabled || '已关闭'}</small>
        <ChevronRight />
      </button>
      <button className="row" onClick={() => go('font')}>
        <Type />
        界面字体<small>{fontName()}</small>
        <ChevronRight />
      </button>
    </>
  );
}

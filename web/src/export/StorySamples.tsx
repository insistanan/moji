import { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Eye, X } from 'lucide-react';
import { compileStory } from './story/compile.ts';
import { sampleAssetSvg, sampleSpecs, sampleMaterial } from './story/samples.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { validatePageSpec, verifyQuotes } from '@shared/export/validate.ts';
import { useDialog } from '../ui/useDialog.ts';
import './studio.css';

// 样张预览（仅开发与验收用）。两份手写 PageSpec 表达截然不同的作品：同一材料的「给朋友」与「给开发者」。
// 样张只在这里手动打开，不会在用户生成失败时作为兜底返回。

type SampleKey = keyof typeof sampleSpecs;

const cards: { key: SampleKey; title: string; note: string }[] = [
  { key: 'friend', title: '《一个问题，可以走多远？》', note: '同一材料 · 给朋友体验' },
  { key: 'developer', title: '开发者版 · 消息路径剖面', note: '同一材料 · 给开发者说明' },
  { key: 'interview', title: '纯文字访谈', note: '没有图片，双声部排版' },
  { key: 'data', title: '多组数据复盘', note: '图表引用数据表，不造数字' },
];

const allowedRefs: Record<SampleKey, Set<string>> = {
  friend: new Set(['t1', 't2', 't3', 'i1', 'i2']),
  developer: new Set(['t4', 't5', 't6']),
  interview: new Set(['t1']),
  data: new Set(['t1']),
};
const allowedLinks = new Set<string>();

export function StorySamples({ close }: { close: () => void }) {
  const dialogRef = useDialog();
  const [key, setKey] = useState<SampleKey>('friend');
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [motion, setMotion] = useState<'full' | 'subtle'>('full');
  const [html, setHtml] = useState('');
  const [error, setError] = useState('');

  const generation = useRef(0);
  async function build(next: SampleKey, nextMotion: 'full' | 'subtle') {
    const current = ++generation.current;
    setHtml('');
    setError('');
    const spec: PageSpec = sampleSpecs[next];
    const checked = validatePageSpec(spec, { allowedRefs: allowedRefs[next], allowedLinks });
    const texts = new Map(sampleMaterial.map((item) => [item.ref, item.text]));
    if (next === 'interview')
      texts.set(
        't1',
        '为什么你总说追问要留在原问题旁边？因为人不是按目录想事情的。你常常要看着原来的那句话，才想得起自己为什么要问。'
      );
    if (next === 'data')
      texts.set(
        't1',
        '示例数据：中位响应时间 (ms) 和样本量 (次)：v1 420 / 1200，v2 310 / 1400，v3 260 / 1500。v3 比 v1 降低 38%。'
      );
    if (checked.page) checked.issues.push(...verifyQuotes(checked.page, texts));
    if (checked.issues.length) {
      setError(checked.issues.map((issue) => issue.message).join('；'));
      return;
    }
    try {
      const assets = spec.assets.map((asset) => ({
        assetId: asset.id,
        dataUrl: sampleAssetSvg(asset.id === 'tree' ? 'tree' : 'entry'),
        bytes: 0,
        mime: 'image/svg+xml',
      }));
      const result = await compileStory({
        spec,
        assets,
        sources: [],
        motion: nextMotion,
      });
      if (current === generation.current) setHtml(result.html);
    } catch (e) {
      if (current === generation.current) setError(e instanceof Error ? e.message : String(e));
    }
  }
  function choose(next: SampleKey) {
    setKey(next);
  }
  function changeMotion(next: 'full' | 'subtle') {
    setMotion(next);
  }
  useEffect(() => {
    void build(key, motion);
    // 仅在打开样张面板或切换样张/动效时编译。
  }, [key, motion]);
  return createPortal(
    <dialog
      ref={dialogRef}
      className="ai-studio story-samples"
      aria-label="样张预览"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <section className="ai-studio-sheet">
        <header className="ai-studio-head">
          <div className="ai-studio-title">
            <small>样张 · 仅用于开发与验收</small>
            <strong>{cards.find((card) => card.key === key)?.title}</strong>
          </div>
          <div className="ai-studio-head-actions">
            {cards.map((card) => (
              <button
                key={card.key}
                type="button"
                className="ai-ghost"
                aria-pressed={card.key === key}
                onClick={() => choose(card.key)}
              >
                {card.note}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={device === 'phone'}
              className="ai-ghost"
              onClick={() => setDevice(device === 'phone' ? 'desktop' : 'phone')}
            >
              {device === 'phone' ? '桌面宽度' : '手机宽度'}
            </button>
            <button
              type="button"
              aria-pressed={motion === 'subtle'}
              className="ai-ghost"
              onClick={() => changeMotion(motion === 'full' ? 'subtle' : 'full')}
            >
              {motion === 'full' ? '完整动效' : '少动效'}
            </button>
            <button type="button" className="icon" aria-label="关闭" onClick={close}>
              <X />
            </button>
          </div>
        </header>
        {error && <p className="ai-error ai-pad">{error}</p>}
        {html && (
          <>
            <p className="ai-notice ai-pad-inline">
              <Eye aria-hidden="true" /> 预览在独立沙箱中等宽显示；成品下载是单文件、断网可读的 HTML。
            </p>
            <div className="ai-stage" data-device={device}>
              <iframe
                key={`${key}-${motion}-${device}`}
                className="ai-frame"
                sandbox="allow-scripts"
                title="样张预览"
                srcDoc={html}
              />
            </div>
          </>
        )}
      </section>
    </dialog>,
    document.body
  );
}

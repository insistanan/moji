import { useState } from 'react';
import { Check } from 'lucide-react';

const fonts = { default: '默认混排', sans: '现代黑体', serif: '书刊宋体', kai: '人文楷体', mono: '等宽字体' };
const contrasts = { soft: '柔和', standard: '标准', crisp: '鲜明' };
const root = document.documentElement;
type Preference = 'font' | 'contrast';
const errors = { font: '', contrast: '' };

function restore(key: Preference, options: Record<string, string>) {
  try {
    const saved = localStorage.getItem(`talk:${key}`);
    if (saved === null) return;
    if (Object.hasOwn(options, saved)) root.dataset[key] = saved;
    else errors[key] = '保存的排版偏好无效，请重新选择。';
  } catch {
    errors[key] = '无法读取浏览器中的排版偏好。';
  }
}
restore('font', fonts);
restore('contrast', contrasts);

function currentFont() {
  return (root.dataset.font ?? 'default') as keyof typeof fonts;
}
export function fontName() {
  return fonts[currentFont()];
}

export function FontPicker() {
  const [selected, setSelected] = useState(currentFont);
  const [contrast, setContrast] = useState(root.dataset.contrast ?? 'standard');
  const [notice, setNotice] = useState(errors.font || errors.contrast);
  function apply(key: Preference, value: string) {
    root.dataset[key] = value;
    if (key === 'font') setSelected(currentFont());
    else setContrast(value);
    try {
      localStorage.setItem(`talk:${key}`, value);
      errors[key] = '';
    } catch {
      errors[key] = '无法保存排版偏好，本次选择仅在此页面有效。';
    }
    setNotice(errors.font || errors.contrast);
  }
  return (
    <>
      <h2>界面字体</h2>
      <article className="type-preview" aria-label="排版预览">
        <small>杭州 · 西湖步行路线</small>
        <h3>沿白堤走到孤山</h3>
        <p>
          从断桥出发，沿湖向西步行约 <strong>30 分钟</strong>，就能到达孤山。
        </p>
      </article>
      <div className="contrast-options">
        <span>文字对比度</span>
        <div className="entry-mode" role="group" aria-label="文字对比度">
          {Object.entries(contrasts).map(([key, label]) => (
            <button key={key} aria-pressed={contrast === key} onClick={() => apply('contrast', key)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="font-choices" role="group" aria-label="界面字体">
        {(Object.keys(fonts) as (keyof typeof fonts)[]).map((font) => (
          <button key={font} aria-pressed={selected === font} onClick={() => apply('font', font)}>
            <span data-font={font}>
              山水之间 <em>Aa 123</em>
            </span>
            <small>{fonts[font]}</small>
            {font === selected && <Check />}
          </button>
        ))}
      </div>
      <small className="font-info">仅使用本机字体。缺少对应字体时，浏览器会使用可用的替代字体。</small>
      {notice && <p role="alert">{notice}</p>}
    </>
  );
}

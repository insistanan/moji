import type { Art } from '@shared/export/page.ts';

// 设计 token → CSS 变量。字体只用系统栈，不加载任何外部字体；颜色由模型给出的色板派生。

export const fontStacks = {
  display: {
    serif: "'Songti SC','Noto Serif CJK SC','Source Han Serif SC',STSong,SimSun,Georgia,serif",
    sans: "system-ui,-apple-system,'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif",
    hand: "'Kaiti SC',KaiTi,STKaiti,'Songti SC',serif",
    mono: "ui-monospace,'Cascadia Code',Consolas,'Courier New',monospace",
  },
  body: {
    serif: "'Songti SC','Noto Serif CJK SC','Source Han Serif SC',STSong,SimSun,Georgia,serif",
    sans: "system-ui,-apple-system,'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif",
  },
} as const;

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  const value = hex.replace('#', '');
  return [parseInt(value.slice(0, 2), 16), parseInt(value.slice(2, 4), 16), parseInt(value.slice(4, 6), 16)];
}
function rgbToHex([r, g, b]: Rgb) {
  return `#${[r, g, b].map((n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0')).join('')}`;
}
export function mix(a: string, b: string, weight: number) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex([x[0] + (y[0] - x[0]) * weight, x[1] + (y[1] - x[1]) * weight, x[2] + (y[2] - x[2]) * weight]);
}
export function luminance(hex: string) {
  const [r, g, b] = hexToRgb(hex).map((n) => {
    const c = n / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const scaleSets = {
  quiet: { base: 'clamp(15px, 1.05vw, 17px)', display: 'clamp(28px, 4vw, 44px)', title: 'clamp(22px, 2.6vw, 30px)', lead: 'clamp(17px, 1.5vw, 20px)', quote: 'clamp(20px, 2.2vw, 28px)', numeral: 'clamp(34px, 4.6vw, 56px)' },
  balanced: { base: 'clamp(16px, 1.1vw, 18px)', display: 'clamp(34px, 5.2vw, 62px)', title: 'clamp(24px, 3vw, 36px)', lead: 'clamp(18px, 1.7vw, 22px)', quote: 'clamp(22px, 2.6vw, 34px)', numeral: 'clamp(40px, 5.6vw, 72px)' },
  dramatic: { base: 'clamp(16px, 1.15vw, 19px)', display: 'clamp(40px, 6.8vw, 86px)', title: 'clamp(26px, 3.4vw, 42px)', lead: 'clamp(19px, 1.9vw, 24px)', quote: 'clamp(24px, 3vw, 40px)', numeral: 'clamp(48px, 7vw, 96px)' },
  poster: { base: 'clamp(16px, 1.15vw, 19px)', display: 'clamp(46px, 8.4vw, 116px)', title: 'clamp(28px, 3.8vw, 48px)', lead: 'clamp(20px, 2vw, 26px)', quote: 'clamp(26px, 3.4vw, 46px)', numeral: 'clamp(56px, 8vw, 120px)' },
} as const;

const spaces = {
  airy: { pad: 'clamp(72px, 11vw, 168px)', gap: 'clamp(18px, 2.2vw, 30px)' },
  normal: { pad: 'clamp(52px, 8vw, 112px)', gap: 'clamp(14px, 1.6vw, 22px)' },
  dense: { pad: 'clamp(36px, 5vw, 72px)', gap: 'clamp(10px, 1.1vw, 16px)' },
} as const;

const radii = { sharp: '2px', soft: '12px', round: '24px' } as const;
const strokeWeights = { thin: '1.4', regular: '2.4', bold: '4' } as const;

export function artVariables(art: Art) {
  const p = art.palette;
  const dark = luminance(p.paper) < 0.35;
  const inkOn = (bg: string) => (contrast(p.ink, bg) >= contrast(p.paper, bg) ? p.ink : p.paper);
  const scale = scaleSets[art.scale];
  const space = spaces[art.space];
  const vars: Record<string, string> = {
    '--paper': p.paper,
    '--ink': p.ink,
    '--ink-bg': p.ink,
    '--accent': p.accent,
    '--accent2': p.accent2,
    '--muted': p.muted,
    '--surface': p.surface,
    '--on-paper': inkOn(p.paper),
    '--on-surface': inkOn(p.surface),
    '--on-accent': inkOn(p.accent),
    '--on-accent2': inkOn(p.accent2),
    '--on-ink': contrast(p.paper, p.ink) >= 4.5 ? p.paper : '#ffffff',
    '--line': mix(p.ink, p.paper, dark ? 0.78 : 0.84),
    '--wash': mix(p.accent, p.paper, dark ? 0.86 : 0.9),
    '--wash-2': mix(p.accent2, p.paper, dark ? 0.86 : 0.9),
    '--soft': mix(p.muted, p.paper, 0.65),
    '--shadow': dark ? 'rgba(0,0,0,.45)' : 'rgba(24,30,28,.12)',
    '--font-display': fontStacks.display[art.display],
    '--font-body': fontStacks.body[art.body],
    '--font-hand': fontStacks.display.hand,
    '--font-mono': fontStacks.display.mono,
    '--fs-body': scale.base,
    '--fs-display': scale.display,
    '--fs-title': scale.title,
    '--fs-lead': scale.lead,
    '--fs-quote': scale.quote,
    '--fs-numeral': scale.numeral,
    '--pad': space.pad,
    '--gap': space.gap,
    '--radius': radii[art.radius],
    '--stroke': strokeWeights[art.stroke],
    '--stroke-ratio': art.stroke === 'thin' ? '1' : art.stroke === 'bold' ? '1.7' : '1.3',
  };
  return Object.entries(vars)
    .map(([key, value]) => `${key}:${value}`)
    .join(';');
}

export function paletteWarnings(art: Art) {
  const p = art.palette;
  const warnings: string[] = [];
  if (contrast(p.ink, p.paper) < 4.5) warnings.push('正文与底色对比度低于 4.5:1');
  if (contrast(p.ink, p.surface) < 4.5) warnings.push('正文与卡片底色对比度低于 4.5:1');
  if (contrast(p.accent, p.paper) < 3) warnings.push('强调色与底色对比度偏低');
  return warnings;
}

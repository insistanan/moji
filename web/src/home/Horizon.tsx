import { memo, useEffect, useRef, useState, type PointerEvent } from 'react';
import { useReducedMotion } from 'motion/react';
import { interpolate } from 'motion';
import { InkStage } from './InkStage.tsx';

// 以设备时钟为准，不需要地理位置。午夜两端使用同一组色值。
const hours = [0, 5, 6, 8, 12, 16, 18, 19, 21, 24];
const sky = interpolate(hours, ['#26345d', '#4b597e', '#ffbc9c', '#ffebc6', '#b7dfeb', '#f3ded2', '#ffaf85', '#a387ae', '#344879', '#26345d']);
const lake = interpolate(hours, ['#394369', '#545678', '#967677', '#5b8578', '#407d82', '#637f7c', '#98645f', '#655780', '#414f7a', '#394369']);
const bank = interpolate(hours, ['#1a2343', '#303554', '#554557', '#285750', '#1e514d', '#334b48', '#553846', '#3a3353', '#222c50', '#1a2343']);
const darkness = interpolate([0, 5, 6.5, 17.5, 19.5, 24], [1, 1, 0, 0, 1, 1]);

function localHour() {
  const date = new Date();
  return date.getHours() + date.getMinutes() / 60;
}
function greeting(hour: number) {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function Sky({ color, night }: { color: string; night: number }) {
  return (
    <g>
      <defs>
        <radialGradient id="sky-wash" cx="73%" cy="96%" r="96%" gradientTransform="translate(.365 0) scale(.5 1)">
          <stop className="sky-color" offset="0" stopColor={color} />
          <stop className="sky-color" offset=".52" stopColor={color} stopOpacity=".78" />
          <stop className="sky-color" offset="1" stopColor={color} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="halo">
          <stop stopColor="#fff3bd" stopOpacity=".62" />
          <stop offset="1" stopColor="#fff1af" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path fill="url(#sky-wash)" d="M0 0H800V183H0Z" />
      <g opacity={night} className="stars" fill="#fff8dc">
        {[[369,102],[480,60],[514,92],[582,34],[610,79],[671,53],[699,81],[738,55],[753,71],[629,43],[562,91]].map(([x,y],i) => (
          <circle key={x} cx={x} cy={y} r={i % 3 === 0 ? 1.75 : 1.1} style={{ animationDelay: `${i * -.73}s` }} />
        ))}
      </g>
    </g>
  );
}

function Flock() {
  return (
    <g className="birds" stroke="var(--near)" fill="none" strokeLinecap="round" strokeWidth="2">
      {[[397,97,1],[431,75,.91],[455,95,.72]].map(([x,y,size],i) => (
        <g key={x} transform={`translate(${x} ${y}) rotate(-12) scale(${size})`}>
          <g className="flight" style={{ animationDelay: `${i * .09}s` }}>
            <path d="M-10-5Q-4-6 0 0Q3-6 10-6" style={{ animationDelay: `${i * .09}s` }} />
          </g>
        </g>
      ))}
    </g>
  );
}

function Lake() {
  return (
    <g fill="currentColor">
      <path d="M547 170q34-18 56-13t37-3q22-9 51-4t56 0q34-9 81-4v37H529Z" />
      <g transform="translate(660 150)">
        <path d="M-3-54h6l5 55H-8Z M-1-55l1-14 1 14Z" />
        {[0, 1, 2, 3, 4].map((n) => (
          <g key={n} transform={`translate(0 ${n * 10 - 55}) scale(${1 + n * .16} 1)`}>
            <path d="M-12 3Q-7 4 0-3Q7 4 12 3L8 6H-8Z" />
            <path d="M-6 6H6V11H-6Z" />
            <path d="M-4 7v2M0 7v2M4 7v2" stroke="#f8e8ca" strokeWidth="1.6" />
          </g>
        ))}
      </g>
    </g>
  );
}

export const Horizon = memo(function Horizon() {
  const svg = useRef<SVGSVGElement>(null);
  const waves = useRef<SVGGElement>(null);
  const last = useRef({ time: -Infinity, x: 0, y: 0, slot: 0 });
  const reduced = useReducedMotion();
  const [hour, setHour] = useState(localHour);
  useEffect(() => {
    const tick = () => setHour(localHour());
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  function reactToPointer(e: PointerEvent<HTMLDivElement>) {
    const tap = e.type === 'pointerdown';
    if (reduced || (!tap && e.pointerType === 'touch')) return;
    const target = e.target as Element;
    if (!e.currentTarget.contains(target) || target.closest('.ink-target')) return;
    const matrix = svg.current?.getScreenCTM();
    if (!matrix) return;
    const { x, y } = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    const area = e.currentTarget;
    area.style.setProperty('--drift', `${Math.max(-8, Math.min(8, (x - 400) / 50))}px`);
    if (Math.hypot(x - 427, y - 88) < 85 || (tap && y < 180)) {
      area.classList.add('stirred');
    }
    if (x < 100 || x > 704 || y < 181 || y > 240 || !waves.current) return;
    const previous = last.current;
    if (!tap && (e.timeStamp - previous.time < 190 || Math.hypot(x - previous.x, y - previous.y) < 23)) return;
    const wave = waves.current.children[previous.slot];
    wave.setAttribute('transform', `translate(${x} ${y})`);
    for (const [i, ring] of Array.from(wave.children).entries()) {
      ring.animate([{ transform: 'scale(.1)', opacity: .78 }, { transform: 'scale(1)', opacity: 0 }],
        { duration: 1150, delay: i * 180, easing: 'cubic-bezier(.16,.55,.38,1)' });
    }
    last.current = { x, y, time: e.timeStamp, slot: (previous.slot + 1) % waves.current.children.length };
  }
  const night = darkness(hour);
  const palette = { '--near': bank(hour), '--water': lake(hour), '--night': night } as React.CSSProperties;
  return (
    <div className="horizon" style={palette}
      onPointerMove={reactToPointer} onPointerDown={reactToPointer}
      onAnimationEnd={(e) => {
        if (e.animationName === 'flock-return') e.currentTarget.classList.remove('stirred');
      }}
      onPointerLeave={(e) => {
        e.currentTarget.style.removeProperty('--drift');
        last.current.time = -Infinity;
      }}>
      <h1>{greeting(hour)}<span>。</span></h1>
      <svg ref={svg} className="landscape" viewBox="0 0 800 240" preserveAspectRatio="xMaxYMax meet" role="group" aria-label="墨叽山水图">
        <defs>
          <filter id="ink-bleed" x="-4%" y="-10%" width="108%" height="120%">
            <feTurbulence seed="8" type="fractalNoise" baseFrequency=".078 .22" numOctaves="3" result="grain" />
            <feDisplacementMap in="SourceGraphic" in2="grain" scale="5" xChannelSelector="R" yChannelSelector="G" />
          </filter>
          <linearGradient id="lake-wash" x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity={.38 + night * .44} />
            <stop offset="1" stopColor="currentColor" stopOpacity={.08 + night * .5} />
          </linearGradient>
          <linearGradient id="mist">
            <stop stopColor="white" stopOpacity="0" />
            <stop offset=".28" stopColor="white" stopOpacity=".25" />
            <stop offset=".63" stopColor="white" />
          </linearGradient>
          <mask id="shore"><path fill="url(#mist)" d="M0 0H800V240H0Z" /></mask>
          <clipPath id="lake-surface"><rect y="182" width="800" height="58" /></clipPath>
        </defs>
        <Sky color={sky(hour)} night={night} />
        <g mask="url(#shore)">
          <g className="ridge" filter="url(#ink-bleed)">
            <path opacity=".22" d="M0 180V157Q102 126 164 146T311 145Q335 132 361 129T407 120Q432 108 445 117T486 129Q496 126 516 136T578 131Q602 104 626 112Q656 122 700 95Q750 61 820 90V186Z" />
            <path opacity=".42" d="M0 182Q109 171 171 156T287 149Q320 161 355 151Q393 130 430 141Q491 169 558 147L631 136Q680 123 719 103T829 106V186Z" />
            <path opacity=".72" d="M0 174Q60 161 127 170T284 162Q315 148 345 162T444 170Q474 158 525 161T617 151Q698 116 730 130Q764 129 820 102V183H0Z" />
          </g>
          <path d="M0 180H800V240H0Z" fill="url(#lake-wash)" />
          <path fill="none" stroke="currentColor" opacity=".3" d="M156 213h185m-45-22h105m133 28h129m-54-27h73m-201 10h64m-292-18h329m-147 27h46" />
        </g>
        <g clipPath="url(#lake-surface)">
          <g className="glints" stroke="#fff3c9" strokeLinecap="round" strokeWidth="2" opacity={.62 + night * .32}>
            <path d="M492 187h42m4 0h11m-65 9h37m-18 11h24m-30 13h8" />
            <path d="M508 191h39m-23 10h22m-32 13h17m-24 10h9" />
          </g>
          <g ref={waves} fill="none" strokeWidth="1.4">
            {Array.from({ length: 8 }, (_, i) => (
              <g key={i}>
                <ellipse rx="48" ry="8" opacity="0" stroke={night > .5 ? '#ffefbc' : 'var(--near)'} vectorEffect="non-scaling-stroke" />
                <ellipse rx="32" ry="5" opacity="0" stroke="#fffdf0" vectorEffect="non-scaling-stroke" />
              </g>
            ))}
          </g>
        </g>
        <Lake />
        <Flock />
        <g filter="url(#ink-bleed)">
          <path className="bank" d="M454 241q51-18 98-16 45-4 99-24t81-20q23-9 36-24l58-13v100Z" />
          <g className="pines">
            {[718, 767, 797].map((x, i) => (
              <g key={x} transform={`translate(${x} ${191 - i * 10}) scale(${.65 + i * .32})`}>
                <path d="M-5 4Q-1-19-6-33T-3-78Q-5-50 0-39T5 2ZM-4-28Q-18-53-47-49Q-23-59-4-36ZM0-47 30-71 0-52Z" />
                <path d="M-60-49Q-48-67-30-59T-12-50Q-33-54-60-49M-39-74Q-31-87-20-84T-3-91Q19-92 21-81L6-83 14-77ZM7-66Q22-83 41-75L48-65ZM-3-32Q6-48 20-44T45-34L11-36Z" />
                <path opacity=".5" d="M-49-69Q-36-87 12-86L22-76ZM-60-45Q-47-68-18-50ZM4-26Q16-44 40-35Z" />
              </g>
            ))}
          </g>
        </g>
        <InkStage hour={hour} night={night} />
      </svg>
    </div>
  );
});

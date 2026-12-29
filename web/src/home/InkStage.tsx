import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { Dialog } from '../ui/Dialog.tsx';

function Ball({ night = false }: { night?: boolean }) {
  return (
    <g className="ink-ball">
      <circle r="32" fill={night ? '#ffeab2' : '#dc6034'} />
      <path d="M-31-5C-22-29 15-42 30-9Q13-30-8-24T-31-5" fill="#ffb05b" opacity=".58" />
      <path d="M-31 5Q-13 41 25 17Q8 36-12 30T-31 5" fill="#803120" opacity=".48" />
      <g className="ball-lines" fill="none" stroke="#4e2e25" strokeWidth="2.5" strokeLinecap="round">
        <path d="M-31 3Q0-3 31 1M-5-31Q8 0-2 31M-21-23Q4-4-19 25M17-26Q-1 0 21 23" />
        <circle r="31" strokeWidth="1.35" strokeDasharray="67 3 9 6 50 4" />
      </g>
    </g>
  );
}

function Portrait({ close }: { close: () => void }) {
  const [taps, setTaps] = useState(0);
  const secret = taps >= 3;
  return (
    <Dialog name="只因山人小像" close={close}>
      <div className="ink-scroll" data-secret={secret}>
        <svg viewBox="0 0 380 320" aria-label="小基立在怪石上，翅尖顶着篮球" role="img">
          <defs>
            <filter id="dry-brush" x="-10%" y="-10%" width="120%" height="120%">
              <feTurbulence type="fractalNoise" baseFrequency=".1 .32" numOctaves="3" seed="23" result="grain" />
              <feDisplacementMap in="SourceGraphic" in2="grain" scale="5" xChannelSelector="R" yChannelSelector="G" />
            </filter>
            <linearGradient id="boulder" x2=".35" y2="1">
              <stop stopColor="#333f3c"/><stop offset="1" stopColor="#616b61" stopOpacity="0"/>
            </linearGradient>
          </defs>
          <g filter="url(#dry-brush)" fill="#42524c">
            <path opacity=".11" d="M0 244Q27 201 47 211T102 189L165 225Q218 135 258 160T380 110V231Z" />
            <path opacity=".14" d="M0 261Q65 253 86 215T155 204L236 237Q276 214 301 183T380 179V252Z" />
            <path fill="url(#boulder)" d="M46 319L74 279L130 268L161 246L230 245L264 268L302 272L340 319Z" />
            <path d="M99 315L145 265L124 305L181 252L156 309L220 279L205 303L277 287L256 315Z" opacity=".32" />
            <path d="M52 319Q69 239 14 163Q61 201 52 319M56 314Q44 214 86 175Q55 225 56 314M55 294Q31 255 9 261Q38 263 55 294M320 315Q316 259 374 213Q332 235 320 315" />
            <path d="M25 182Q-1 166 11 135Q32 152 25 182M74 202Q79 163 97 156L92 170L74 202" opacity=".58" />
          </g>
          <g className="master">
            <image href="/moji.svg" x="86" y="69" width="191" height="191" />
            <path d="M246 145Q292 154 295 112Q305 151 272 162L282 157Q251 174 246 145" fill="#252c2a" />
            <g transform="translate(296 82)"><Ball /></g>
          </g>
          <g className="soul"><image href="/moji.svg" x="149" y="22" width="79" height="79" /></g>
          <text x="37" y="17" writingMode="vertical-rl" fill="#272c29" fontSize="21">只因山人</text>
          <g transform="translate(26 111) rotate(-4)">
            <path fill="#b8452c" d="M0 1 22 0 23 25 1 24Z" />
            <text x="3" y="19" fill="#fff4de" fontSize="16">叽</text>
          </g>
        </svg>
        <button type="button" aria-label="翻看山人题款" onClick={() => setTaps((n) => (n + 1) % 4)}>
          <strong aria-live="polite">{['小基，字半拍。', '山中无甲子。', '练习两年半。', '一坤年，功成，魂出窍。'][taps]}</strong>
          <small>{secret ? '魂先走了，发型还在。' : '擅丹青，通音律，偶以日为球。'}</small>
        </button>
      </div>
    </Dialog>
  );
}

type Act = 'ball' | 'rap' | 'encore';
const lines = {
  ball: ['日落了？我拍的。', '水花压得很小。', '两下。还有半下。'],
  rap: ['一舟两桨，三分靠晃。', '山不转，肩膀转。', '左翅押韵，右翅运球。'],
  encore: ['哎哟，露出鸡脚了。'],
};

function Target({ label, x, y, onPlay, children }: {
  label: string;
  x: number;
  y: number;
  onPlay: () => void;
  children: ReactNode;
}) {
  return (
    <g transform={`translate(${x} ${y})`} role="button" tabIndex={0} aria-label={label}
      className="ink-target" onClick={onPlay}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        if (!e.repeat) onPlay();
      }}>
      <title>{label}</title>
      <circle className="ink-hit" r="44" fill="transparent" />
      {children}
    </g>
  );
}

export function InkStage({ hour, night }: { hour: number; night: number }) {
  const [portrait, setPortrait] = useState(false);
  const [act, setAct] = useState<{ type: Act; serial: number; caption: string }>();
  const serial = useRef(0);
  const counts = useRef({ ball: 0, rap: 0, encore: 0 });
  const sequence = useRef('');
  const dark = night > .5;
  const arc = dark ? ((hour + 6.5) % 24) / 13 : (hour - 5) / 14;
  const x = 491 + arc * 100;
  const y = 116 - Math.sin(arc * Math.PI) * 58;
  const offsets = { '--to-lake': `${185 - y}px`, '--to-wing': `${446 - x}px`, '--wing-height': `${149 - y}px` } as CSSProperties;

  function play(type: 'ball' | 'rap') {
    sequence.current = (sequence.current + (type === 'ball' ? '球' : '拍')).slice(-3);
    const move = sequence.current === '球球拍' ? 'encore' : type;
    const index = counts.current[move]++;
    setAct({ type: move, serial: ++serial.current,
      caption: lines[move][index % lines[move].length] });
  }
  useEffect(() => {
    if (!act) return;
    const timer = window.setTimeout(() => setAct(undefined), 3200);
    return () => window.clearTimeout(timer);
  }, [act]);

  return (
    <g className="ink-stage" data-act={act?.type} style={offsets}>
      <g key={`beat-${act?.serial}`} className="beat-mountains" aria-hidden="true">
        {Array.from({ length: 39 }, (_, i) => (
          <g key={i} transform={`translate(${242 + i * 12} 181)`}>
            <path d={`M-5 0Q-3 -5 0 -${10 + (i * 37) % 52}L4 0Z`}
              style={{ animationDelay: `${(i % 7) * -.061}s` }} />
          </g>
        ))}
      </g>
      <Target x={385} y={174} onPlay={() => play('rap')} label="小基，来一段！">
        <g className="boat" key={`boat-${act?.serial}`}>
          <g className="dancer">
            <image href="/moji.svg" x="-35" y="-39" width="70" height="70" />
            <path d="M21 9 38-10" stroke="#2a302f" strokeWidth="3.7" strokeLinecap="round" />
            <circle cx="39" cy="-12" r="6" fill="#282d2a" />
            <path d="m36-16 7 6" stroke="#d4cfbb" strokeWidth="1.5" />
          </g>
          <path fill="var(--near)" d="M-79 20Q-26 34 71 21Q63 32 52 36Q17 41-59 35Z" />
          <path d="M-69 26Q-9 34 61 27" fill="none" stroke="#efe2c9" strokeWidth="1.7" />
          <path className="oar" d="M-16 6-70 44m4-3-9 6" stroke="var(--near)" strokeWidth="3" strokeLinecap="round" />
          <path d="M-90 41h92m-59 5h66m10-4h41" stroke="var(--water)" opacity=".62" />
          <g className="ink-shout" stroke="#c54e2b" strokeWidth="3" strokeLinecap="round">
            <path d="M47-26l7-10m0 18 14-3m-16 11 10 5"/>
          </g>
        </g>
      </Target>
      <Target x={x} y={y} label={dark ? '把月亮当球拍' : '拍一下太阳'} onPlay={() => play('ball')}>
        <circle fill="url(#halo)" r="72" pointerEvents="none" />
        <g key={`bounce-${act?.serial}`} className="ink-bounce">
          <Ball night={dark} />
          {dark && <image className="moon-chick" href="/moji.svg" x="-18" y="-44" width="36" height="36" />}
        </g>
      </Target>
      {act && (
        <g className="ink-gag" key={act.serial} pointerEvents="none">
          {act.type === 'ball' && [0, 1, 2].map((n) => (
            <g key={n} transform={`translate(${x} 207)`}>
              <g className="ink-splash" style={{ animationDelay: `${[.54, 1.27, 1.83][n]}s` }}>
                <path d="M-14-5q-22-3-39-22 5 16 39 22M12-5q29-6 37-25Q44-8 12-5" />
                <circle cx="-59" cy="-32" r="3"/><circle cx="53" cy="-39" r="2.4"/>
                <ellipse rx="64" ry="6" fill="none" stroke="currentColor" strokeWidth="2" />
              </g>
            </g>
          ))}
          <g className="ink-caption" transform="translate(355 111)">
            <path fill="#fffaf0" d="M-104-22Q-86-24 98-22L105 13 23 16 28 25 7 16-103 15Z" />
            <text textAnchor="middle" fill="#352f28" fontSize="18" y="4">{act.caption}</text>
          </g>
        </g>
      )}
      <Target x={738} y={198} label="展开只因山人小像" onPlay={() => setPortrait(true)}>
        <g className="ink-seal" transform="rotate(-6)">
          <path d="M-24-23 23-25 25 23-22 25Z" fill="#b83826" stroke="#ffead1" strokeWidth="1.4" />
          <path d="M-20-19 19-21 21 19-18 21Z" fill="none" stroke="#ffdfbb" strokeDasharray="49 3 17 1" />
          <text fill="#ffebca" fontSize="16" textAnchor="middle"><tspan x="0" y="-3">只因</tspan><tspan x="0" y="15">山人</tspan></text>
        </g>
      </Target>
      {createPortal(
        <>
          <span className="ink-announcement" role="status">{act?.caption}</span>
          <AnimatePresence>{portrait && <Portrait close={() => setPortrait(false)} />}</AnimatePresence>
        </>, document.body
      )}
    </g>
  );
}

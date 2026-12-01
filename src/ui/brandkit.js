'use strict'
// The SintBot brand for the small pages the service renders itself: the first-run setup page,
// the Feishu QR page `sintbot connect` opens, and the Feishu sign-in hand-off page.
// Same tokens, mark, wordmark and fonts as the console, so these pages look like the console.
//
// Tokens: the --sb-* variables of the brand controls (same names and values as the console and
// sintbot.com). BASE is theme-free, LIGHT is the default theme, DARK replaces it in dark mode.
// Each ends with a semicolon so they can be written one after another inside one rule.
// Marks: the black-disc mark, the bold white-disc mark for dark backgrounds, and the drawn
// wordmark (an outline, not a font; it takes the text colour). Copied from the brand artwork;
// when the artwork changes, copy it again rather than editing the paths here.
const fs = require('node:fs')
const path = require('node:path')

const TOKENS_BASE = `--sb-grain:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.95' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 .045 0 0 0 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");--sb-ink:#121214;--sb-signal:#ff611a;--sb-ease:cubic-bezier(.22,1,.36,1);--sb-sans:"Aspekta","PingFang SC",sans-serif;--sb-mono:"Fragment Mono",ui-monospace,Menlo,monospace;--sb-lcd:"Doto","Fragment Mono",monospace;
  --sb-key-signal:linear-gradient(180deg,#ff6a26,#f85c16) padding-box,linear-gradient(180deg,#ff9c6e,#dc4c0d) border-box;
  --sb-key-signal-down:linear-gradient(#ec5411,#ec5411) padding-box,linear-gradient(180deg,#c5420a,#ff9466) border-box;
  --sb-window-fg:#f2f2f2;`

const TOKENS_LIGHT = `--sb-ground:#e8e8e8;--sb-face:#f0f0f0;--sb-raised:#f7f7f7;--sb-well:#e2e2e2;--sb-seam:#d0d0d0;--sb-window:#141416;
  --sb-fg:#121214;--sb-fg2:#5c5e63;--sb-fg3:#a8a8a8;--sb-on-pri:#fff;--sb-off-fg:#b4b4b4;
  --sb-line:rgba(18,18,20,.13);--sb-line-hi:rgba(255,255,255,.88);
  --sb-hair:inset 0 .5px 0 rgba(255,255,255,.95),inset 0 -.5px 0 rgba(0,0,0,.05);
  --sb-sunk:inset 0 .5px 1px rgba(0,0,0,.13),inset 0 0 0 .5px rgba(0,0,0,.04),0 .5px 0 rgba(255,255,255,.9);
  --sb-gap:0 0 0 .5px rgba(0,0,0,.17);
  --sb-lift:0 0 0 .5px rgba(0,0,0,.17),0 1px 1px -.5px rgba(0,0,0,.18),0 2.5px 3.5px -1.5px rgba(0,0,0,.16);
  --sb-float:0 0 0 .5px rgba(18,18,20,.12),0 1px 1.5px rgba(0,0,0,.04),0 6px 14px -8px rgba(0,0,0,.16);
  --sb-window-edge:inset 0 0 0 .5px #000,0 .5px 0 rgba(255,255,255,.9);
  --sb-key:linear-gradient(180deg,#f5f5f5,#eaeaea) padding-box,linear-gradient(180deg,#fff,#d4d4d4) border-box;
  --sb-key-down:linear-gradient(#e6e6e6,#e6e6e6) padding-box,linear-gradient(180deg,#cdcdcd,#f4f4f4) border-box;
  --sb-key-off:linear-gradient(#ececec,#ececec) padding-box,linear-gradient(#e1e1e1,#e1e1e1) border-box;
  --sb-key-pri:linear-gradient(180deg,#2b2b2e,#1b1b1d) padding-box,linear-gradient(180deg,#56565b,#060607) border-box;
  --sb-key-pri-down:linear-gradient(#161618,#161618) padding-box,linear-gradient(180deg,#000,#3c3c40) border-box;
  --sb-grain:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.95' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 .045 0 0 0 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
  --sb-plate:var(--sb-grain),linear-gradient(180deg,#f4f4f4,#ececec);--sb-groove:#c6c6c6;--sb-part:#1212141f;--sb-part-hi:#ffffffd9;
  --sb-edge:inset 0 1px 0 #ffffffe6,inset 0 -1px 0 #00000012,inset 0 0 0 .5px #ffffff73,0 0 0 .5px #00000042,0 1px 1px #00000012,0 3px 6px -3px #00000026;
  --sb-cell:inset 0 1px 0 #ffffffe6,inset 1px 0 0 #ffffffb3;
  --sb-recess:inset 0 1px 2px #000000a6,inset 0 0 0 .5px #000,0 1px 0 #ffffffe6;
  --sb-dish:inset 0 1px 1.5px #00000029,inset 0 0 0 .5px #00000012,0 1px 0 #fffffff2;--sb-dish-bg:#e5e5e5;
  --sb-drop:0 7px 10px -7px #00000033;
  --sb-hover:1.03;--sb-lamp:#c4c4c4;--sb-lamp-ok:#1f9d55;--sb-lamp-fail:#d9363e;--sb-dot:#bdbdbd;--sb-tip-bg:#121214;--sb-tip-fg:#fff;--sb-grille:#1b1b1d;
  --sb-rib-hi:rgba(255,255,255,.9);--sb-rib-lo:rgba(0,0,0,.14);
  --sb-io-off:#e3e3e3;--sb-io-mark:#fafafa;--sb-io-rim:linear-gradient(180deg,#fff,#d1d1d1);--sb-io-face:linear-gradient(180deg,#f2f2f2,#e8e8e8);
  --sb-tint:#1212140a;--sb-tint-on:#12121414;--sb-scrim:#12121438;--sb-rim:#00000042;--sb-plate-top:#f4f4f4;--sb-plate-end:#ececec;--sb-thumb:#1212142e;--sb-thumb-hi:#12121466;
  --sb-chev:/*icon:chevron-down@10x6 crop=5 7.8 14 8.4 color=#5c5e63*/url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='5 7.8 14 8.4' width='10' height='6' fill='none' stroke='%235c5e63' stroke-width='1.75' stroke-linecap='butt' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6l6 -6'/%3E%3C/svg%3E");`

const TOKENS_DARK = `--sb-ground:#09090a;--sb-face:#1a1a1c;--sb-raised:#212123;--sb-well:#0e0e0f;--sb-seam:#050506;--sb-window:#030304;
  --sb-fg:#f2f2f2;--sb-fg2:#98989d;--sb-fg3:#5a5a5f;--sb-on-pri:#121214;--sb-off-fg:#56565b;
  --sb-line:rgba(255,255,255,.1);--sb-line-hi:rgba(0,0,0,.5);
  --sb-hair:inset 0 .5px 0 rgba(255,255,255,.075),inset 0 -.5px 0 rgba(0,0,0,.45);
  --sb-sunk:inset 0 .5px 1.5px rgba(0,0,0,.8),0 .5px 0 rgba(255,255,255,.07);
  --sb-gap:0 0 0 .5px rgba(0,0,0,.9);
  --sb-lift:0 0 0 .5px rgba(0,0,0,.9),0 1px 1.5px -.5px rgba(0,0,0,.6),0 3px 4px -1.5px rgba(0,0,0,.5);
  --sb-float:0 0 0 .5px rgba(255,255,255,.09),0 8px 18px -10px rgba(0,0,0,.9);
  --sb-window-edge:inset 0 0 0 .5px #000,0 .5px 0 rgba(255,255,255,.07);
  --sb-key:linear-gradient(180deg,#303033,#27272a) padding-box,linear-gradient(180deg,#505055,#19191b) border-box;
  --sb-key-down:linear-gradient(#212123,#212123) padding-box,linear-gradient(180deg,#111112,#3a3a3e) border-box;
  --sb-key-off:linear-gradient(#1f1f21,#1f1f21) padding-box,linear-gradient(#27272a,#27272a) border-box;
  --sb-key-pri:linear-gradient(180deg,#f5f5f5,#e3e3e3) padding-box,linear-gradient(180deg,#fff,#b8b8b8) border-box;
  --sb-key-pri-down:linear-gradient(#d9d9d9,#d9d9d9) padding-box,linear-gradient(180deg,#a6a6a6,#f0f0f0) border-box;
  --sb-grain:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.95' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .028 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
  --sb-plate:var(--sb-grain),linear-gradient(180deg,#1d1d1f,#18181a);--sb-groove:#050506;--sb-part:#00000080;--sb-part-hi:#ffffff0f;
  --sb-edge:inset 0 1px 0 #ffffff14,inset 0 -1px 0 #00000080,0 0 0 .5px #000,0 1px 1px #0000004d,0 3px 6px -3px #00000080;
  --sb-cell:inset 0 1px 0 #ffffff12,inset 1px 0 0 #ffffff0a;
  --sb-recess:inset 0 1px 2px #000000e6,inset 0 0 0 .5px #000,0 1px 0 #ffffff14;
  --sb-dish:inset 0 1px 1.5px #000000b3,inset 0 0 0 .5px #00000066,0 1px 0 #ffffff12;--sb-dish-bg:#0e0e0f;
  --sb-drop:0 8px 12px -8px #000000b3;
  --sb-hover:1.1;--sb-lamp:#4c4c51;--sb-lamp-ok:#3ecf72;--sb-lamp-fail:#ff4d4f;--sb-dot:#4a4a4f;--sb-tip-bg:#f2f2f2;--sb-tip-fg:#121214;--sb-grille:#2c2c2f;
  --sb-rib-hi:rgba(255,255,255,.16);--sb-rib-lo:rgba(0,0,0,.6);
  --sb-io-off:#0c0c0d;--sb-io-mark:rgba(255,255,255,.34);--sb-io-rim:linear-gradient(180deg,#5a5a5f,#1c1c1e);--sb-io-face:linear-gradient(180deg,#39393c,#2e2e31);
  --sb-tint:#ffffff0a;--sb-tint-on:#ffffff14;--sb-scrim:#0000009e;--sb-rim:#000;--sb-plate-top:#1d1d1f;--sb-plate-end:#18181a;--sb-thumb:#ffffff24;--sb-thumb-hi:#ffffff4d;
  --sb-chev:/*icon:chevron-down@10x6 crop=5 7.8 14 8.4 color=#98989d*/url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='5 7.8 14 8.4' width='10' height='6' fill='none' stroke='%2398989d' stroke-width='1.75' stroke-linecap='butt' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6l6 -6'/%3E%3C/svg%3E");`

const MARK = '<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="50" cy="50" r="49.5"/><path fill="#fff" d="M25.56 30.38Q25.56 28.38 27.35 27.49L35.99 23.16Q37.78 22.27 37.78 24.27L37.78 32.02Q37.78 34.02 39.57 34.91L72.65 51.46Q74.44 52.35 74.44 54.35L74.44 69.62Q74.44 71.62 72.65 72.51L64.01 76.84Q62.22 77.73 60.22 77.73L39.78 77.73Q37.78 77.73 35.99 76.84L27.35 72.51Q25.56 71.62 25.56 69.62L25.56 63.75Q25.56 61.75 27.35 60.86L35.99 56.53Q37.78 55.64 37.78 57.64L37.78 61.16Q37.78 63.16 39.57 64.05L42.57 65.56Q44.36 66.45 46.36 66.45L53.64 66.45Q55.64 66.45 57.43 65.56L60.43 64.05Q62.22 63.16 62.22 61.16L62.22 60.84Q62.22 58.84 60.43 57.94L27.35 41.4Q25.56 40.51 25.56 38.51ZM64.54 22.82Q65.39 21.12 66.24 22.82L67.94 26.22Q68.79 27.92 70.49 28.77L73.89 30.47Q75.59 31.32 73.89 32.17L70.49 33.87Q68.79 34.72 67.94 36.42L66.24 39.82Q65.39 41.52 64.54 39.82L62.84 36.42Q61.99 34.72 60.29 33.87L56.89 32.17Q55.19 31.32 56.89 30.47L60.29 28.77Q61.99 27.92 62.84 26.22Z"/></svg>'
const MARK_REVERSED = '<svg class="logo rev" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="50" cy="50" r="49.5" fill="#fff"/><path d="M24.89 30.48Q24.89 28.38 26.77 27.44L37.43 22.11Q39.3 21.17 39.3 23.27L39.3 29.76Q39.3 31.86 41.18 32.8L73.23 48.83Q75.11 49.77 75.11 51.87L75.11 69.52Q75.11 71.62 73.23 72.56L62.57 77.89Q60.7 78.83 58.59 78.83L41.41 78.83Q39.3 78.83 37.43 77.89L26.77 72.56Q24.89 71.62 24.89 69.52L24.89 63.96Q24.89 61.86 26.77 60.92L37.43 55.59Q39.3 54.65 39.3 56.75L39.3 60.45Q39.3 62.55 41.18 63.49L43.94 64.87Q45.81 65.81 47.91 65.81L52.09 65.81Q54.19 65.81 56.06 64.87L58.82 63.49Q60.7 62.55 60.7 60.45L60.7 59.35Q60.7 57.25 58.82 56.31L26.77 40.29Q24.89 39.35 24.89 37.25ZM64.81 21.81Q65.75 19.93 66.69 21.81L68.34 25.12Q69.28 27 71.16 27.94L74.47 29.59Q76.35 30.53 74.47 31.47L71.16 33.13Q69.28 34.06 68.34 35.94L66.69 39.25Q65.75 41.13 64.81 39.25L63.15 35.94Q62.22 34.06 60.34 33.13L57.03 31.47Q55.15 30.53 57.03 29.59L60.34 27.94Q62.22 27 63.15 25.12Z"/></svg>'
const WORDMARK = '<svg class="word" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 286.95 64" width="62.77" height="14" role="img" aria-label="SintBot" focusable="false"><path fill="currentColor" fill-rule="evenodd" d="M0 9.65Q0 7.36 2.05 6.34L11.97 1.37Q14.03 0.34 14.03 2.64L14.03 11.54Q14.03 13.83 16.08 14.85L54.05 33.85Q56.1 34.87 56.1 37.16L56.1 54.69Q56.1 56.99 54.05 58.01L44.13 62.98Q42.08 64 39.78 64L16.32 64Q14.03 64 11.97 62.98L2.05 58.01Q0 56.99 0 54.69L0 47.95Q0 45.66 2.05 44.64L11.97 39.67Q14.03 38.65 14.03 40.94L14.03 44.98Q14.03 47.28 16.08 48.3L19.52 50.03Q21.58 51.05 23.87 51.05L32.23 51.05Q34.53 51.05 36.58 50.03L40.02 48.3Q42.08 47.28 42.08 44.98L42.08 44.61Q42.08 42.32 40.02 41.29L2.05 22.3Q0 21.28 0 18.98ZM44.74 0.98Q45.72 -0.98 46.69 0.98L48.64 4.88Q49.62 6.83 51.57 7.8L55.47 9.76Q57.42 10.73 55.47 11.71L51.57 13.66Q49.62 14.63 48.64 16.59L46.69 20.49Q45.72 22.44 44.74 20.49L42.79 16.59Q41.81 14.63 39.86 13.66L35.96 11.71Q34.01 10.73 35.96 9.76L39.86 7.8Q41.81 6.83 42.79 4.88ZM62.95 21.85Q62.95 20 64.8 20L73.1 20Q74.95 20 74.95 21.85L74.95 62.15Q74.95 64 73.1 64L64.8 64Q62.95 64 62.95 62.15ZM62.95 2.85Q62.95 1 64.8 1L73.1 1Q74.95 1 74.95 2.85L74.95 11.15Q74.95 13 73.1 13L64.8 13Q62.95 13 62.95 11.15ZM82.45 21.85Q82.45 20 84.3 20L110.6 20Q112.45 20 114.1 20.83L122.8 25.17Q124.45 26 124.45 27.85L124.45 62.15Q124.45 64 122.6 64L114.3 64Q112.45 64 112.45 62.15L112.45 36.15Q112.45 34.31 110.8 33.48L107.64 31.9Q105.99 31.08 104.14 31.08L102.76 31.08Q100.91 31.08 99.26 31.9L96.1 33.48Q94.45 34.31 94.45 36.15L94.45 62.15Q94.45 64 92.6 64L84.3 64Q82.45 64 82.45 62.15ZM133.95 6.85Q133.95 5 135.8 5L144.1 5Q145.95 5 145.95 6.85L145.95 18.15Q145.95 20 147.8 20L153.1 20Q154.95 20 154.95 21.85L154.95 29.23Q154.95 31.08 153.1 31.08L147.8 31.08Q145.95 31.08 145.95 32.92L145.95 47.85Q145.95 49.69 147.6 50.52L150.76 52.1Q152.41 52.92 154.26 52.92L154.6 52.92Q156.45 52.92 156.45 54.77L156.45 62.15Q156.45 64 154.6 64L147.8 64Q145.95 64 144.3 63.17L135.6 58.83Q133.95 58 133.95 56.15L133.95 32.92Q133.95 31.08 132.1 31.08L131.3 31.08Q129.45 31.08 129.45 29.23L129.45 21.85Q129.45 20 131.3 20L132.1 20Q133.95 20 133.95 18.15ZM163.45 1.85Q163.45 0 165.3 0L188.6 0Q190.45 0 192.1 0.83L200.8 5.17Q202.45 6 202.45 7.85L202.45 27.12Q202.45 28.96 204.1 29.79L204.8 30.14Q206.45 30.96 206.45 32.81L206.45 56.15Q206.45 58 204.8 58.83L196.1 63.17Q194.45 64 192.6 64L165.3 64Q163.45 64 163.45 62.15ZM175.45 23.12Q175.45 24.96 177.3 24.96L182.14 24.96Q183.99 24.96 185.64 24.14L188.8 22.56Q190.45 21.73 190.45 19.88L190.45 16.15Q190.45 14.31 188.8 13.48L185.64 11.9Q183.99 11.08 182.14 11.08L177.3 11.08Q175.45 11.08 175.45 12.92ZM175.45 51.08Q175.45 52.92 177.3 52.92L186.14 52.92Q187.99 52.92 189.64 52.1L192.8 50.52Q194.45 49.69 194.45 47.85L194.45 41.12Q194.45 39.27 192.8 38.44L189.64 36.86Q187.99 36.04 186.14 36.04L177.3 36.04Q175.45 36.04 175.45 37.88ZM222.8 20.83Q224.45 20 226.3 20L241.6 20Q243.45 20 245.1 20.83L253.8 25.17Q255.45 26 255.45 27.85L255.45 56.15Q255.45 58 253.8 58.83L245.1 63.17Q243.45 64 241.6 64L226.3 64Q224.45 64 222.8 63.17L214.1 58.83Q212.45 58 212.45 56.15L212.45 27.85Q212.45 26 214.1 25.17ZM226.1 33.48Q224.45 34.31 224.45 36.15L224.45 47.85Q224.45 49.69 226.1 50.52L229.26 52.1Q230.91 52.92 232.76 52.92L235.14 52.92Q236.99 52.92 238.64 52.1L241.8 50.52Q243.45 49.69 243.45 47.85L243.45 36.15Q243.45 34.31 241.8 33.48L238.64 31.9Q236.99 31.08 235.14 31.08L232.76 31.08Q230.91 31.08 229.26 31.9ZM264.45 6.85Q264.45 5 266.3 5L274.6 5Q276.45 5 276.45 6.85L276.45 18.15Q276.45 20 278.3 20L283.6 20Q285.45 20 285.45 21.85L285.45 29.23Q285.45 31.08 283.6 31.08L278.3 31.08Q276.45 31.08 276.45 32.92L276.45 47.85Q276.45 49.69 278.1 50.52L281.26 52.1Q282.91 52.92 284.76 52.92L285.1 52.92Q286.95 52.92 286.95 54.77L286.95 62.15Q286.95 64 285.1 64L278.3 64Q276.45 64 274.8 63.17L266.1 58.83Q264.45 58 264.45 56.15L264.45 32.92Q264.45 31.08 262.6 31.08L261.8 31.08Q259.95 31.08 259.95 29.23L259.95 21.85Q259.95 20 261.8 20L262.6 20Q264.45 20 264.45 18.15Z"/></svg>'

// Fonts: the console carries Aspekta, Fragment Mono and Doto inline, one `@font-face{…}` per
// line at the top of its style. The pages take those same lines instead of shipping a second
// copy. Without them a page still renders, in the system fonts.
const CONSOLE_HTML = path.join(__dirname, 'console.html')
const FONT_COUNT = 3

function readFontFaces(file = CONSOLE_HTML) {
  let html
  try { html = fs.readFileSync(file, 'utf8') } catch (error) { return { css: '', problem: `cannot read ${path.basename(file)} (${error.code || error.message})` } }
  const faces = html.split('\n').filter(line => line.startsWith('@font-face{') && line.trimEnd().endsWith('}') && !/<\/style/i.test(line))
  if (!faces.length) return { css: '', problem: `no @font-face lines in ${path.basename(file)}` }
  return { css: faces.join('\n'), count: faces.length, problem: faces.length === FONT_COUNT ? '' : `expected ${FONT_COUNT} @font-face lines in ${path.basename(file)}, found ${faces.length}` }
}

let cached = null, logged = false
// Read once per process. `log`, when given, hears about a missing or changed font block once.
function brandFonts(log) {
  if (!cached) cached = readFontFaces()
  if (cached.problem && typeof log === 'function' && !logged) { logged = true; log(`page fonts: ${cached.problem}; using system fonts`) }
  return cached.css
}

module.exports = { TOKENS_BASE, TOKENS_LIGHT, TOKENS_DARK, MARK, MARK_REVERSED, WORDMARK, FONT_COUNT, readFontFaces, brandFonts }

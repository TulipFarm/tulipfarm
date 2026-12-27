import type { CSSProperties } from 'react';

export type TerminalSegment = { text: string; style?: CSSProperties };

type Look = {
  foreground?: string | undefined;
  background?: string | undefined;
  bold?: boolean;
  faint?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
};

const canvas = '#1e1f29';
const ink = '#f8f8f2';
const palette = [
  '#6272a4',
  '#ff5555',
  '#50fa7b',
  '#f1fa8c',
  '#bd93f9',
  '#ff79c6',
  '#8be9fd',
  '#f8f8f2',
  '#8f9bc8',
  '#ff6e6e',
  '#69ff94',
  '#ffffa5',
  '#d6acff',
  '#ff92df',
  '#a4ffff',
  '#ffffff',
];
// oxlint-disable-next-line no-control-regex
const escapes = /\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\[[0-?]*|[^[\]]?)/g;

function indexedColour(value: number): string | undefined {
  if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
  if (value < 16) return palette[value];
  if (value > 231) {
    const grey = 8 + (value - 232) * 10;
    return `rgb(${grey}, ${grey}, ${grey})`;
  }
  const level = (step: number) => (step ? 55 + step * 40 : 0);
  const cube = value - 16;
  return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`;
}

function trueColour(values: readonly number[]): string | undefined {
  return values.length === 3 && values.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
    ? `rgb(${values.join(', ')})`
    : undefined;
}

function applyCodes(look: Look, codes: string): Look {
  if (codes === '') return {};
  let next = look;
  const parts = codes.split(';');
  for (let at = 0; at < parts.length; at++) {
    const part = parts[at] ?? '';
    if (part === '') {
      next = {};
      continue;
    }
    const [code = NaN, ...inline] = part.split(':').map(value => (value === '' ? NaN : Number(value)));
    if (code === 38 || code === 48) {
      let colour: string | undefined;
      if (inline.length) {
        colour =
          inline[0] === 5
            ? indexedColour(inline[1] ?? NaN)
            : inline[0] === 2
              ? trueColour(inline.slice(-3))
              : undefined;
      } else if (parts[at + 1] === '5') {
        colour = indexedColour(Number(parts[at + 2] ?? NaN));
        at += 2;
      } else if (parts[at + 1] === '2') {
        colour = trueColour(parts.slice(at + 2, at + 5).map(Number));
        at += 4;
      } else {
        break;
      }
      if (colour) next = { ...next, [code === 38 ? 'foreground' : 'background']: colour };
    } else if (code === 0) next = {};
    else if (code === 1) next = { ...next, bold: true };
    else if (code === 2) next = { ...next, faint: true };
    else if (code === 3) next = { ...next, italic: true };
    else if (code === 4) next = { ...next, underline: inline[0] !== 0 };
    else if (code === 7) next = { ...next, inverse: true };
    else if (code === 9) next = { ...next, strike: true };
    else if (code === 22) next = { ...next, bold: false, faint: false };
    else if (code === 23) next = { ...next, italic: false };
    else if (code === 24) next = { ...next, underline: false };
    else if (code === 27) next = { ...next, inverse: false };
    else if (code === 29) next = { ...next, strike: false };
    else if (code === 39) next = { ...next, foreground: undefined };
    else if (code === 49) next = { ...next, background: undefined };
    else if (code >= 30 && code <= 37) next = { ...next, foreground: palette[code - 30] };
    else if (code >= 90 && code <= 97) next = { ...next, foreground: palette[code - 82] };
    else if (code >= 40 && code <= 47) next = { ...next, background: palette[code - 40] };
    else if (code >= 100 && code <= 107) next = { ...next, background: palette[code - 92] };
  }
  return next;
}

function styleOf(look: Look): CSSProperties | undefined {
  const background = look.inverse ? (look.foreground ?? ink) : look.background;
  const foreground = look.inverse ? (look.background ?? canvas) : (look.foreground ?? (background && canvas));
  const lines = [look.underline && 'underline', look.strike && 'line-through'].filter(Boolean).join(' ');
  const style: CSSProperties = {
    ...(foreground ? { color: foreground } : {}),
    ...(background ? { backgroundColor: background } : {}),
    ...(look.bold ? { fontWeight: 600 } : {}),
    ...(look.faint ? { opacity: 0.7 } : {}),
    ...(look.italic ? { fontStyle: 'italic' } : {}),
    ...(lines ? { textDecoration: lines } : {}),
  };
  return Object.keys(style).length ? style : undefined;
}

export function terminalSegments(value: string): TerminalSegment[] {
  const segments: (TerminalSegment & { key: string })[] = [];
  let look: Look = {};
  const add = (text: string) => {
    if (!text) return;
    const style = styleOf(look);
    const key = JSON.stringify(style ?? null);
    const last = segments.at(-1);
    if (last?.key === key) last.text += text;
    else segments.push({ key, text, ...(style ? { style } : {}) });
  };
  let from = 0;
  for (const match of value.matchAll(escapes)) {
    add(value.slice(from, match.index));
    from = match.index + match[0].length;
    if (match[2] === 'm') look = applyCodes(look, match[1] ?? '');
  }
  add(value.slice(from));
  return segments.map(({ text, style }) => (style ? { text, style } : { text }));
}

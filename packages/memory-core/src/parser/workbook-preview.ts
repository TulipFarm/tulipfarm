import { MediaCollector, gapLabels } from './collector.js';
import { KnowledgeParseError } from './contracts.js';
import type { KnowledgeParseInput } from './contracts.js';
import { stripPlaceholderMarkers } from './media-contracts.js';
import type { ExtractionSegment } from './media-contracts.js';
import type { XmlElement } from './xml.js';

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main|';
const hidden = (node: XmlElement) => /^(1|true)$/.test(node.attributes.get('|hidden') ?? '');
const clean = (value: string) => stripPlaceholderMarkers(value).replace(/[\r\n\t]/g, ' ');
const child = (node: XmlElement, name: string) => node.children.find(item => item.name === ns + name);
export type SimpleCell = { reference: string; style?: string | undefined; type?: string | undefined; value: string };

const simpleCell =
  /<c r="([A-Z]{1,3}[1-9]\d{0,6})"(?: s="(\d{1,8})")?(?: t="([ns])")?><v>([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)<\/v><\/c>/y;

export function simpleRow(source: string, start: number, strings: XmlElement[] | undefined) {
  const cells: SimpleCell[] = [];
  let position = start;
  while (!source.startsWith('</row>', position)) {
    simpleCell.lastIndex = position;
    const match = simpleCell.exec(source);
    if (!match?.[1] || !match[4] || cells.length >= 16384) return;
    const [, reference, style, type, value] = match;
    if (type === 's' ? !/^\d+$/.test(value) || !strings?.[Number(value)] : !Number.isFinite(Number(value)))
      throw new KnowledgeParseError('malformed');
    cells.push({ reference, style, type, value });
    position = simpleCell.lastIndex;
  }
  return { cells, end: position + 6 };
}
function text(node?: XmlElement) {
  return clean(
    node?.children.map(item => (item.name === ns + 't' ? item.text : child(item, 't')?.text)).join('') ?? '',
  );
}

export class WorkbookPreview {
  readonly styles = new Set<number>();
  readonly segments: ExtractionSegment[] = [];
  readonly collector = new MediaCollector();
  private offset = 0;
  private readonly end: number;
  private readonly window: NonNullable<KnowledgeParseInput['workbookWindow']>;

  constructor(window: NonNullable<KnowledgeParseInput['workbookWindow']>) {
    this.window = window;
    this.end = Math.min(window.end ?? Infinity, window.start + 64_000);
  }

  sheet(entry: XmlElement, index: number, strings?: XmlElement[]) {
    const name = (entry.attributes.get('|name') ?? '').slice(0, 256);
    const segment: ExtractionSegment = { location: { kind: 'sheet', sheet: index + 1, name }, markdown: '' };
    this.collector.at(`sheet:${index + 1}`, segment.location);
    const visible = (entry.attributes.get('|state') ?? 'visible') === 'visible';
    if (!visible) this.collector.gap('other', 'unsupported-media', gapLabels.hiddenSheet);
    const selected = visible && (this.window.sheet === undefined || this.window.sheet === name);
    const append = (value: string) => {
      if (!selected || this.offset >= this.end) return;
      const from = Math.max(0, this.window.start - this.offset);
      const to = Math.min(value.length, this.end - this.offset);
      if (to > from) {
        if (!segment.markdown) this.segments.push(segment);
        segment.markdown += value.slice(from, to);
      }
      this.offset += value.length;
    };
    append(`## ${clean(name)}\n`);
    let previous = 0;
    let omitted = false;
    let uncached = false;
    const columns = new Set<number>();
    return (root: XmlElement, row: XmlElement, simple?: SimpleCell[]) => {
      if (!previous) {
        for (const col of child(root, 'cols')?.children ?? []) {
          if (!hidden(col)) continue;
          const max = Math.min(16384, Number(col.attributes.get('|max')));
          for (let i = Number(col.attributes.get('|min')); i <= max; i++) columns.add(i);
        }
      }
      const number = Number(row.attributes.get('|r') ?? previous + 1);
      if (number <= previous) throw new KnowledgeParseError('malformed');
      previous = number;
      const skip = hidden(row);
      let last = 0;
      for (const cell of simple ?? row.children) {
        const compact = 'reference' in cell;
        const ref = /^([A-Z]+)(\d+)$/.exec(compact ? cell.reference : (cell.attributes.get('|r') ?? ''));
        if (!ref?.[1] || Number(ref[2]) !== number) throw new KnowledgeParseError('malformed');
        let column = 0;
        for (const letter of ref[1]) column = column * 26 + letter.charCodeAt(0) - 64;
        if (column <= last || column > 16384) throw new KnowledgeParseError('malformed');
        const style = compact ? cell.style : cell.attributes.get('|s');
        if (style !== undefined) this.styles.add(Number(style));
        const raw = compact ? cell.value : (child(cell, 'v')?.text ?? '');
        if (!compact && !raw.trim() && child(cell, 'f') && !uncached) {
          this.collector.gap('other', 'unsupported-media', gapLabels.uncachedFormula);
          uncached = true;
        }
        if (!skip && selected && this.offset < this.end) append('\t'.repeat(column - last - (last ? 0 : 1)));
        last = column;
        if (skip || columns.has(column)) {
          if (!omitted) this.collector.gap('other', 'unsupported-media', gapLabels.hiddenCells);
          omitted = true;
          continue;
        }
        if (!selected || this.offset >= this.end) continue;
        const type = compact ? cell.type : cell.attributes.get('|t');
        append(
          type === 's'
            ? text(strings?.[Number(raw)])
            : !compact && type === 'inlineStr'
              ? text(child(cell, 'is'))
              : type === 'b' && raw
                ? raw.trim() === '1'
                  ? 'TRUE'
                  : 'FALSE'
                : clean(raw),
        );
      }
      if (!skip) append('\n');
    };
  }

  finish(root: XmlElement) {
    if (child(root, 'drawing')) this.collector.gap('other', 'unsupported-media', 'Sheet drawing');
  }
}

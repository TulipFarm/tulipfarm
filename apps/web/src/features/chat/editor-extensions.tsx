import { Extension, Node, mergeAttributes, type Editor, type Range } from '@tiptap/core';
import type { ChatDocument } from '@tulipfarm/conversations/rich-content';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import Suggestion, { type SuggestionKeyDownProps, type SuggestionProps } from '@tiptap/suggestion';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { ReactNode } from 'react';
import { BookOpenIcon } from '@tulipfarm/icons';
import { FileTypeIcon } from '@tulipfarm/sprout/attachment';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { MentionGroup, MentionList, MentionOption, MentionStatus } from '@tulipfarm/sprout/mention-list';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';

export type FileNodeMetadata = { name: string; mediaType: string };
export type EditorSuggestionItem = {
  id: string;
  group?: string;
  title: string;
  description?: string;
  keepDescription?: boolean;
  source?: 'tulipfarm' | 'google';
  media?: ReactNode;
  apply: (editor: Editor, range: Range) => void;
};
export type EditorSuggestionState = {
  key: string;
  label: string;
  query: string;
  items: readonly EditorSuggestionItem[];
  active: number;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  select: (index: number) => void;
} | null;

export const emptyChatDocument: ChatDocument['doc'] = { type: 'doc', content: [{ type: 'paragraph' }] };

function renderSuggestionItems(state: NonNullable<EditorSuggestionState>) {
  const hasGroups = state.items.some(item => item.group);
  if (!hasGroups) {
    return state.items.map((item, index) => (
      <MentionOption
        key={item.id}
        id={`${state.key}-option-${index}`}
        active={index === state.active}
        onSelect={() => state.select(index)}
        media={item.media}
        title={item.title}
        description={item.description}
        data-source={item.source}
        data-keep-description={item.keepDescription}
      />
    ));
  }
  const sections: { group: string; entries: { item: EditorSuggestionItem; index: number }[] }[] = [];
  for (let index = 0; index < state.items.length; index++) {
    const item = state.items[index]!;
    const group = item.group ?? 'Other';
    const last = sections[sections.length - 1];
    if (last && last.group === group) last.entries.push({ item, index });
    else sections.push({ group, entries: [{ item, index }] });
  }
  return sections.map(section => (
    <MentionGroup key={section.group} label={section.group}>
      {section.entries.map(({ item, index }) => (
        <MentionOption
          key={item.id}
          id={`${state.key}-option-${index}`}
          active={index === state.active}
          onSelect={() => state.select(index)}
          media={item.media}
          title={item.title}
          description={item.description}
          data-source={item.source}
          data-keep-description={item.keepDescription}
        />
      ))}
    </MentionGroup>
  ));
}

export function EditorSuggestionPanel({
  state,
  layout = 'default',
  loading = 'Searching…',
  empty,
  notice,
  error = { message: 'Couldn’t load suggestions. Check your connection, then retry.', retry: 'Retry' },
}: {
  state: NonNullable<EditorSuggestionState>;
  layout?: 'default' | 'command';
  loading?: string;
  empty: string | ((query: string) => string);
  notice?: ReactNode;
  error?: { message: string; retry: string };
}) {
  const status = state.failed ? (
    <MentionStatus tone="error" action={{ label: error.retry, onAction: state.retry }}>
      {error.message}
    </MentionStatus>
  ) : state.items.length ? undefined : state.loading ? (
    <MentionStatus tone="loading">{loading}</MentionStatus>
  ) : (
    <MentionStatus tone="empty">{typeof empty === 'string' ? empty : empty(state.query)}</MentionStatus>
  );
  const list = (
    <MentionList
      id={`${state.key}-suggestions`}
      label={state.label}
      status={
        status || notice ? (
          <>
            {status}
            {notice}
          </>
        ) : undefined
      }
      announcement={
        state.items.length
          ? `${state.items.length} ${state.items.length === 1 ? 'option' : 'options'}. Use Up and Down to choose, Enter to select, Escape to close.`
          : undefined
      }
    >
      {renderSuggestionItems(state)}
    </MentionList>
  );
  return layout === 'command' ? (
    <div className="slash-command-panel" data-picker={state.key}>
      {list}
    </div>
  ) : (
    list
  );
}

export function fileReferenceExtension(resolve: (source: string, id: string) => FileNodeMetadata | null) {
  return Node.create({
    name: 'fileReference',
    inline: true,
    group: 'inline',
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        source: { default: 'tulipfarm' },
        id: { default: '' },
      };
    },
    parseHTML() {
      return [{ tag: 'span[data-file-reference]' }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', mergeAttributes(HTMLAttributes, { 'data-file-reference': '' })];
    },
    addNodeView() {
      return ReactNodeViewRenderer((props: NodeViewProps) => {
        const metadata = resolve(String(props.node.attrs.source), String(props.node.attrs.id));
        return (
          <NodeViewWrapper as="span" contentEditable={false}>
            <span className="composer-chip" data-kind="file">
              <span className="composer-chip-file-icon" aria-hidden="true">
                <FileTypeIcon name={metadata?.name ?? ''} mediaType={metadata?.mediaType ?? ''} />
              </span>
              <span className="truncate">{metadata?.name ?? 'File'}</span>
            </span>
          </NodeViewWrapper>
        );
      });
    },
  });
}

export type ComposerMentionKind = 'skill' | 'agent' | 'member';

export function composerMentionExtension() {
  return Node.create({
    name: 'composerMention',
    inline: true,
    group: 'inline',
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        kind: { default: 'agent' },
        id: { default: '' },
        label: { default: '' },
        image: { default: null },
      };
    },
    parseHTML() {
      return [{ tag: 'span[data-composer-mention]' }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', mergeAttributes(HTMLAttributes, { 'data-composer-mention': '' })];
    },
    addNodeView() {
      return ReactNodeViewRenderer((props: NodeViewProps) => {
        const kind = String(props.node.attrs.kind) as ComposerMentionKind;
        const id = String(props.node.attrs.id ?? '');
        const label = String(props.node.attrs.label ?? '');
        const image = typeof props.node.attrs.image === 'string' ? props.node.attrs.image : null;
        return (
          <NodeViewWrapper as="span" contentEditable={false}>
            <span className="composer-chip" data-kind={kind}>
              {kind === 'skill' ? (
                <span className="composer-chip-icon" aria-hidden="true">
                  <BookOpenIcon size="sm" />
                </span>
              ) : kind === 'agent' ? (
                <span className="composer-chip-icon" aria-hidden="true">
                  <MonsterAvatar agentId={id} size={16} />
                </span>
              ) : (
                <span className="composer-chip-avatar" aria-hidden="true">
                  <EntityAvatar seed={id} name={label} image={image} size="sm" />
                </span>
              )}
              <span className="truncate">{kind === 'skill' ? `/${label}` : label}</span>
            </span>
          </NodeViewWrapper>
        );
      });
    },
  });
}

export const keepFocusExtension = Extension.create({
  name: 'keepFocus',
  addProseMirrorPlugins() {
    return [new Plugin({ props: { attributes: { tabindex: '0' } } })];
  },
});

const laterTrigger = /\s[@#/]/u;
export const ownsSuggestion = (query: string) => !laterTrigger.test(query);

export function suggestionExtension(options: {
  key: string;
  char: string;
  label: string;
  allowSpaces?: boolean;
  debounce?: number;
  allow?: (query: string) => boolean;
  initial?: (query: string, editor: Editor) => EditorSuggestionItem[];
  items: (
    query: string,
    signal: AbortSignal,
    editor: Editor,
    preview: (items: EditorSuggestionItem[]) => void,
  ) => Promise<EditorSuggestionItem[]>;
  onState: (state: EditorSuggestionState) => void;
}) {
  return Extension.create({
    name: `${options.key}Suggestion`,
    addProseMirrorPlugins() {
      let failed = false;
      let showPreview: (query: string, items: EditorSuggestionItem[]) => void = () => {};
      const load = (query: string, signal: AbortSignal, editor: Editor) =>
        options.items(query, signal, editor, items => {
          if (!signal.aborted) showPreview(query, items);
        });
      return [
        Suggestion<EditorSuggestionItem>({
          editor: this.editor,
          pluginKey: new PluginKey(options.key),
          char: options.char,
          allowSpaces: options.allowSpaces ?? true,
          startOfLine: false,
          debounce: options.debounce ?? 0,
          ...(options.allow && {
            allow: ({ state, range }) =>
              options.allow!(state.doc.textBetween(range.from + options.char.length, range.to)),
          }),
          items: async ({ query, signal, editor }) => {
            failed = false;
            try {
              return await load(query, signal, editor);
            } catch (error) {
              if (!signal.aborted) failed = true;
              throw error;
            }
          },
          command: ({ editor, range, props }) => props.apply(editor, range),
          render: () => {
            let current: SuggestionProps<EditorSuggestionItem> | null = null;
            let active = 0;
            let retrying: AbortController | null = null;
            const stopRetry = () => {
              retrying?.abort();
              retrying = null;
            };
            const retry = () => {
              const props = current;
              if (!props) return;
              stopRetry();
              const controller = new AbortController();
              retrying = controller;
              failed = false;
              publish();
              load(props.query, controller.signal, props.editor).then(
                items => {
                  if (retrying !== controller || !current) return;
                  retrying = null;
                  const highlighted = current.items[active]?.id;
                  current = { ...current, items };
                  highlight(highlighted);
                  publish();
                },
                () => {
                  if (retrying !== controller) return;
                  retrying = null;
                  failed = true;
                  publish();
                },
              );
            };
            const show = (props: SuggestionProps<EditorSuggestionItem>) => {
              const highlighted = current?.query === props.query ? current.items[active]?.id : undefined;
              current =
                props.loading && options.initial
                  ? { ...props, items: options.initial(props.query, props.editor) }
                  : props;
              highlight(highlighted);
              publish();
            };
            const highlight = (id: string | undefined) => {
              active = Math.max(0, current?.items.findIndex(item => item.id === id) ?? 0);
            };
            showPreview = (query, items) => {
              if (current?.query !== query) return;
              const highlighted = current.items[active]?.id;
              current = { ...current, items };
              highlight(highlighted);
              publish();
            };
            const publish = () => {
              if (!current) return;
              const selected = Math.min(active, Math.max(0, current.items.length - 1));
              options.onState({
                key: options.key,
                label: options.label,
                query: current.query,
                items: current.items,
                active: selected,
                loading: current.loading || retrying !== null,
                failed: !current.loading && retrying === null && failed,
                retry,
                select: index => {
                  const item = current?.items[index];
                  if (item) current?.command(item);
                },
              });
            };
            return {
              onStart: props => {
                stopRetry();
                show(props);
              },
              onUpdate: props => {
                stopRetry();
                show(props);
              },
              onKeyDown: ({ event }: SuggestionKeyDownProps) => {
                if (event.key === 'Escape') {
                  options.onState(null);
                  return true;
                }
                if (!current?.items.length) return false;
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  active = (active + (event.key === 'ArrowDown' ? 1 : current.items.length - 1)) % current.items.length;
                  publish();
                  return true;
                }
                if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                  current.command(current.items[active]!);
                  return true;
                }
                return false;
              },
              onExit: () => {
                stopRetry();
                current = null;
                options.onState(null);
              },
            };
          },
        }),
      ];
    },
  });
}

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Editor, Range } from '@tiptap/core';
import {
  ArrowLeftIcon,
  BookOpenIcon,
  CheckIcon,
  CpuIcon,
  MapIcon,
  MinimizeIcon,
  PaperclipIcon,
  TerminalIcon,
} from '@tulipfarm/icons';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import type { RichTextEditorHandle } from '@tulipfarm/sprout/rich-text-editor';
import { requestSignal } from '@/lib/http';
import { skillApi } from '@/features/skills/api';
import { compactCommandName } from './compaction-copy';
import type { ChatMode, ComposerModel } from './composer';
import type { SkillReference } from './conversation-api';
import {
  EditorSuggestionPanel,
  suggestionExtension,
  type EditorSuggestionItem,
  type EditorSuggestionState,
} from './editor-extensions';
import { groupModels } from './model-picker';
import { skillAt } from './skill-trigger';

type ReviewedSkill = Awaited<ReturnType<ReturnType<typeof skillApi>['reviewed']>>['workspace'][number];

const resultLimit = 12;
const version = (revision: string) => `Version ${revision.slice(0, 8)}`;

function matchesQuery(query: string, ...fields: (string | undefined)[]) {
  if (!query) return true;
  const needle = query.toLowerCase();
  return fields.some(field => field?.toLowerCase().startsWith(needle));
}

function hasSkillChip(editor: Editor, skillId: string) {
  let found = false;
  editor.state.doc.descendants(node => {
    if (node.type.name === 'composerMention' && node.attrs.kind === 'skill' && node.attrs.id === skillId) {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

function removeSkillChips(editor: Editor) {
  editor
    .chain()
    .command(({ tr, state }) => {
      const positions: { from: number; to: number }[] = [];
      state.doc.descendants((node, pos) => {
        if (node.type.name === 'composerMention' && node.attrs.kind === 'skill') {
          positions.push({ from: pos, to: pos + node.nodeSize });
        }
      });
      for (let i = positions.length - 1; i >= 0; i--) {
        const entry = positions[i]!;
        tr.delete(entry.from, entry.to);
      }
      return true;
    })
    .run();
}

function insertSkillChip(editor: Editor, skill: SkillReference, range?: Range) {
  const chip = [
    { type: 'composerMention', attrs: { kind: 'skill', id: skill.skillId, label: skill.name, image: null } },
    { type: 'text', text: ' ' },
  ];
  const chain = range ? editor.chain().focus() : editor.chain();
  if (range) {
    chain.insertContentAt(range, chip);
  } else {
    chain.insertContentAt(1, chip);
  }
  chain
    .command(({ tr, state }) => {
      const positions: { from: number; to: number }[] = [];
      state.doc.descendants((node, pos) => {
        if (node.type.name === 'composerMention' && node.attrs.kind === 'skill') {
          positions.push({ from: pos, to: pos + node.nodeSize });
        }
      });
      for (let i = positions.length - 2; i >= 0; i--) {
        const entry = positions[i]!;
        tr.delete(entry.from, entry.to);
      }
      return true;
    })
    .run();
}

function modelMedia(model: ComposerModel, active: boolean) {
  if (active) {
    return (
      <span className="flex text-primary">
        <CheckIcon size="md" aria-hidden="true" />
      </span>
    );
  }
  if (model.brand) return <BrandIcon brand={model.brand} size="inline" />;
  return <model.logo size={16} aria-hidden="true" />;
}

function modelDescription(model: ComposerModel, active: boolean) {
  if (model.disabled) return model.unavailableReason ?? 'Unavailable';
  const parts: string[] = [];
  if (active) parts.push('Current');
  if (model.isDefault) parts.push('Default');
  if (model.plan) parts.push(`${model.plan} plan`);
  return parts.join(' · ') || undefined;
}

export type SlashCommandPickerOptions = {
  workspaceId: string;
  input: RefObject<RichTextEditorHandle | null>;
  content: unknown;
  enabled: boolean;
  skillsEnabled: boolean;
  canCompact: boolean;
  onCompact: () => void;
  onUploadFile: () => void;
  mode?: { value: ChatMode; onChange: (mode: ChatMode) => void } | undefined;
  model: ComposerModel | null;
  models: readonly ComposerModel[];
  onModelChange: (id: string) => void;
};

export function useSlashCommandPicker(options: SlashCommandPickerOptions) {
  const api = useMemo(() => skillApi(options.workspaceId), [options.workspaceId]);
  const [staged, setStaged] = useState<SkillReference | null>(null);
  const [suggestion, setSuggestion] = useState<EditorSuggestionState>(null);
  const [command, setCommand] = useState(false);
  const pendingChipRef = useRef<SkillReference | null>(null);
  const stagedRef = useRef(staged);
  stagedRef.current = staged;
  const current = useRef({ ...options, api });
  current.current = { ...options, api };

  useEffect(() => {
    const editor = options.input.current?.editor();
    if (!editor) return;
    if (pendingChipRef.current) {
      const pending = pendingChipRef.current;
      pendingChipRef.current = null;
      if (!hasSkillChip(editor, pending.skillId)) {
        insertSkillChip(editor, pending);
      }
      return;
    }
    if (staged && !hasSkillChip(editor, staged.skillId)) {
      setStaged(null);
    }
  }, [options.content, options.input, staged]);

  const extension = useMemo(
    () =>
      suggestionExtension({
        key: 'slash',
        char: '/',
        label: 'Slash commands',
        allowSpaces: true,
        debounce: 150,
        allow: query => current.current.enabled && skillAt(`/${query}`, query.length + 1) !== null,
        items: async (query, signal, editor) => {
          const state = current.current;
          const trimmedStart = query.trimStart();
          const lowered = trimmedStart.toLowerCase();
          const leading = editor.getText().trimStart().startsWith(`/${query}`);
          const typingCompact =
            leading && (lowered === `${compactCommandName} ` || lowered.startsWith(`${compactCommandName} `));
          setCommand(typingCompact);
          if (typingCompact) return [];

          if (lowered === 'model' && query.endsWith(' ')) {
            return buildModelItems(state, '');
          }
          if (lowered.startsWith('model ')) {
            return buildModelItems(state, trimmedStart.slice(6).trim());
          }

          const filter = trimmedStart.trim();
          const builtIns: EditorSuggestionItem[] = [];

          if (matchesQuery(filter, 'file', 'upload', 'attach')) {
            builtIns.push({
              id: 'add:file',
              group: 'Add',
              title: 'File',
              description: 'Upload files from your computer',
              media: <PaperclipIcon size="md" aria-hidden="true" />,
              apply: (target, range) => {
                target.chain().focus().deleteRange(range).run();
                state.onUploadFile();
              },
            });
          }

          if (state.mode && matchesQuery(filter, 'plan')) {
            const active = state.mode.value === 'plan';
            builtIns.push({
              id: 'add:plan',
              group: 'Add',
              title: 'Plan',
              description: active ? 'Active · Leave plan mode' : 'Enter or leave plan mode',
              media: (
                <span className="flex text-info">
                  <MapIcon size="md" aria-hidden="true" />
                </span>
              ),
              apply: (target, range) => {
                target.chain().focus().deleteRange(range).run();
                state.mode?.onChange(active ? 'normal' : 'plan');
              },
            });
          }

          if (state.mode && matchesQuery(filter, 'code', 'coding')) {
            const active = state.mode.value === 'code';
            builtIns.push({
              id: 'add:code',
              group: 'Add',
              title: 'Code',
              description: active ? 'Active · Leave code mode' : 'Enter or leave code mode',
              media: <TerminalIcon size="md" aria-hidden="true" />,
              apply: (target, range) => {
                target.chain().focus().deleteRange(range).run();
                state.mode?.onChange(active ? 'normal' : 'code');
              },
            });
          }

          if (state.canCompact && !stagedRef.current && leading && matchesQuery(filter, compactCommandName)) {
            builtIns.push({
              id: 'command:compact',
              group: 'Commands',
              title: 'Compact',
              description: 'Compact older conversation history',
              media: <MinimizeIcon size="md" aria-hidden="true" />,
              apply: (target, range) => {
                target.chain().focus().deleteRange(range).run();
                state.onCompact();
              },
            });
          }

          if (state.models.length > 0 && matchesQuery(filter, 'model')) {
            builtIns.push({
              id: 'command:model',
              group: 'Commands',
              title: 'Model',
              description: state.model
                ? `Select the model for this conversation · ${state.model.label}`
                : 'Select the model for this conversation',
              media: <CpuIcon size="md" aria-hidden="true" />,
              apply: (target, range) => {
                target.chain().focus().deleteRange(range).insertContent('/model ').run();
              },
            });
          }

          if (!state.skillsEnabled) return builtIns;

          try {
            const page = await state.api.reviewed(requestSignal(signal), undefined, filter, resultLimit);
            const skills = [...page.workspace]
              .sort((left: ReviewedSkill, right: ReviewedSkill) => left.name.localeCompare(right.name))
              .map((item): EditorSuggestionItem => ({
                id: `skill:${item.id}:${item.revision}`,
                group: 'Skills',
                title: item.name,
                description: item.description.trim() || `Workspace skill · ${version(item.revision)}`,
                media: <BookOpenIcon size="md" aria-hidden="true" />,
                apply: (target, range) => {
                  const nextSkill: SkillReference = { skillId: item.id, revision: item.revision, name: item.name };
                  pendingChipRef.current = null;
                  setStaged(nextSkill);
                  insertSkillChip(target, nextSkill, range);
                },
              }));
            return [...builtIns, ...skills];
          } catch (error) {
            if (builtIns.length > 0) return builtIns;
            throw error;
          }
        },
        onState: setSuggestion,
      }),
    [],
  );

  const inModelSubmenu = !!suggestion && suggestion.query.trimStart().toLowerCase().startsWith('model ');

  return {
    stage: (skill: SkillReference) => {
      setStaged(skill);
      const editor = options.input.current?.editor();
      if (editor) {
        pendingChipRef.current = null;
        insertSkillChip(editor, skill);
      } else {
        pendingChipRef.current = skill;
      }
    },
    staged: options.skillsEnabled ? staged : null,
    extension,
    suggestion: command ? null : suggestion,
    panel:
      suggestion && !command ? (
        <EditorSuggestionPanel
          state={suggestion}
          layout="command"
          loading={inModelSubmenu ? 'Loading models…' : 'Loading commands…'}
          empty={query =>
            inModelSubmenu
              ? `No models match “${query.trim().slice(5).trim()}”.`
              : query.trim()
                ? `No commands or skills match “${query.trim()}”.`
                : 'No commands available.'
          }
          error={{ message: 'Couldn’t load skills. Check your connection, then retry.', retry: 'Retry' }}
        />
      ) : null,
    remove: () => {
      pendingChipRef.current = null;
      setStaged(null);
      const editor = options.input.current?.editor();
      if (editor) removeSkillChips(editor);
      options.input.current?.focus();
    },
    clear: () => {
      pendingChipRef.current = null;
      setStaged(null);
    },
    toggle: () => {
      const editor = options.input.current?.editor();
      if (!editor) return;
      if (suggestion) {
        const { from } = editor.state.selection;
        const start = Math.max(1, from - suggestion.query.length - 1);
        const slice = editor.state.doc.textBetween(start, from);
        if (slice === `/${suggestion.query}`) {
          editor.chain().focus().deleteRange({ from: start, to: from }).run();
          return;
        }
        setSuggestion(null);
        editor.chain().focus().run();
        return;
      }
      const { from } = editor.state.selection;
      const prev = from > 1 ? editor.state.doc.textBetween(from - 1, from) : '';
      const prefix = prev === '' || /\s/u.test(prev) ? '/' : ' /';
      editor.chain().focus().insertContent(prefix).run();
    },
  };
}

function buildModelItems(state: SlashCommandPickerOptions, filter: string): EditorSuggestionItem[] {
  const groups = groupModels(state.models);
  const items: EditorSuggestionItem[] = [
    {
      id: 'model:back',
      group: 'Model',
      title: 'Back to commands',
      description: 'Return to slash commands',
      media: <ArrowLeftIcon size="md" aria-hidden="true" />,
      apply: (target, range) => {
        target.chain().focus().deleteRange(range).insertContent('/').run();
      },
    },
  ];
  for (const entry of groups) {
    const candidate = entry.model;
    if (!matchesQuery(filter, candidate.label, candidate.id, candidate.plan)) continue;
    const active = state.model?.id === candidate.id || entry.offers.some(offer => offer.id === state.model?.id);
    const desc = modelDescription(candidate, active);
    items.push({
      id: `model:${candidate.id}`,
      group: 'Models',
      title: candidate.label,
      ...(desc ? { description: desc } : {}),
      media: modelMedia(candidate, active),
      apply: (target, range) => {
        if (candidate.disabled) return;
        target.chain().focus().deleteRange(range).run();
        state.onModelChange(candidate.id);
      },
    });
  }
  return items;
}

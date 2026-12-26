import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CodeIcon, MoonIcon, SunIcon, TerminalIcon } from '@tulipfarm/icons';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { useAssistantName } from '@/features/chat/bud-context';
import {
  chatFontOptions,
  codeFontOptions,
  darkCodeThemeOptions,
  interfaceFontOptions,
  lightCodeThemeOptions,
  type AppearancePreferences,
} from '@/lib/appearance';

type SampleTone = 'light' | 'dim' | 'dark';

function resolveSampleTone(prefs: AppearancePreferences, override: SampleTone | null): SampleTone {
  if (override) return override;
  if (prefs.colorMode === 'dim') return 'dim';
  if (prefs.colorMode === 'dark') return 'dark';
  if (prefs.colorMode === 'light') return 'light';
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
  return 'light';
}

function optionLabel<T extends string>(options: ReadonlyArray<{ value: T; label: string }>, value: T): string {
  return options.find(option => option.value === value)?.label ?? value;
}

export function WorkspaceSample({ prefs }: { prefs: AppearancePreferences }) {
  const assistantName = useAssistantName();
  const [override, setOverride] = useState<SampleTone | null>(null);
  const prevLightTheme = useRef(prefs.codeThemeLight);
  const prevDarkTheme = useRef(prefs.codeThemeDark);

  useEffect(() => {
    setOverride(null);
  }, [prefs.colorMode]);

  useEffect(() => {
    if (prevLightTheme.current !== prefs.codeThemeLight) {
      prevLightTheme.current = prefs.codeThemeLight;
      setOverride('light');
    }
  }, [prefs.codeThemeLight]);

  useEffect(() => {
    if (prevDarkTheme.current !== prefs.codeThemeDark) {
      prevDarkTheme.current = prefs.codeThemeDark;
      setOverride(current => (current === 'dim' || prefs.colorMode === 'dim' ? 'dim' : 'dark'));
    }
  }, [prefs.codeThemeDark, prefs.colorMode]);

  const tone = resolveSampleTone(prefs, override);
  const isDark = tone === 'dim' || tone === 'dark';
  const codeTheme = isDark ? prefs.codeThemeDark : prefs.codeThemeLight;
  const uiFontLabel = optionLabel(interfaceFontOptions, prefs.interfaceFont);
  const chatFontLabel = prefs.chatFont === 'match' ? uiFontLabel : optionLabel(chatFontOptions, prefs.chatFont);
  const codeFontLabel = optionLabel(codeFontOptions, prefs.codeFont);
  const codeThemeLabel = optionLabel(isDark ? darkCodeThemeOptions : lightCodeThemeOptions, codeTheme);

  return (
    <div
      className={isDark ? 'dark' : 'light'}
      data-sprout-theme="tulipfarm"
      data-dark-tone={tone === 'dim' ? 'dim' : tone === 'dark' ? 'black' : undefined}
      data-accent={prefs.accent}
      data-interface-font={prefs.interfaceFont}
      data-interface-scale={prefs.interfaceScale}
      data-chat-font={prefs.chatFont}
      data-chat-size={prefs.chatFontSize}
      data-code-font={prefs.codeFont}
      data-code-size={prefs.codeFontSize}
      data-preview-code-theme={codeTheme}
      data-code-wrap={prefs.codeLineWrap ? 'true' : 'false'}
    >
      <div className="appearance-sample-frame">
        <div className="appearance-sample-topbar">
          <div className="flex min-w-0 items-center gap-2">
            <span className="appearance-sample-dot" aria-hidden="true" />
            <span className="truncate text-xs font-medium text-muted-foreground">Acme Ops</span>
            <span className="text-xs text-muted-foreground" aria-hidden="true">
              /
            </span>
            <span className="truncate text-xs font-medium text-foreground">Q4 Renewals</span>
          </div>
          <ToggleGroup
            aria-label="Sample lighting"
            variant="outline"
            size="sm"
            spacing={0}
            value={[tone]}
            onValueChange={next => {
              if (next[0] === 'light' || next[0] === 'dim' || next[0] === 'dark') setOverride(next[0]);
            }}
          >
            <ToggleGroupItem value="light">
              <SunIcon size={13} aria-hidden="true" />
              Light
            </ToggleGroupItem>
            <ToggleGroupItem value="dim">Dim</ToggleGroupItem>
            <ToggleGroupItem value="dark">
              <MoonIcon size={13} aria-hidden="true" />
              Dark
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        <div className="appearance-sample-toolbar">
          <div className="flex min-w-0 items-center gap-2">
            <span className="appearance-subtle-chip">Approval gate</span>
            <span className="appearance-sample-meta">12 accounts · $148k</span>
          </div>
          <span className="appearance-primary-chip">Approve change</span>
        </div>

        <div className="appearance-sample-thread">
          <div className="appearance-sample-user-turn">
            Require finance sign-off on renewals above $25k before sending the bill.
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{assistantName}</span>
              <span className="appearance-sample-meta">Just now</span>
            </div>
            <p className="appearance-sample-chat">
              Updated <code className="appearance-sample-inline-code">approvalThreshold</code> in the renewal workflow
              and queued the two enterprise accounts over $25k for finance review before Friday&apos;s billing run.
            </p>
          </div>
        </div>

        <div className="appearance-sample-artifact" data-preview-code-theme={codeTheme}>
          <div className="appearance-sample-artifact-header">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <CodeIcon size={13} aria-hidden="true" />
              renewal-gate.ts
            </span>
            <span className="appearance-sample-meta">{prefs.codeLineWrap ? 'Wrap on' : 'Wrap off'}</span>
          </div>

          <div className="appearance-sample-code" data-wrap={prefs.codeLineWrap ? 'true' : 'false'}>
            <div className="appearance-sample-code-line">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">14</span>
              <span className="appearance-diff-sign" />
              <span className="appearance-sample-code-text">
                <span className="sprout-syntax-comment">{'// Require finance approval for high-value contracts'}</span>
              </span>
            </div>
            <div className="appearance-sample-code-line" data-kind="del">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">15</span>
              <span className="appearance-diff-sign">-</span>
              <span className="appearance-sample-code-text">
                <span className="sprout-syntax-keyword">const</span> approvalThreshold{' '}
                <span className="sprout-syntax-punctuation">=</span>{' '}
                <span className="appearance-diff-del-token">
                  <span className="sprout-syntax-constant">50_000</span>
                </span>
                <span className="sprout-syntax-punctuation">;</span>
              </span>
            </div>
            <div className="appearance-sample-code-line" data-kind="add">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">15</span>
              <span className="appearance-diff-sign">+</span>
              <span className="appearance-sample-code-text">
                <span className="sprout-syntax-keyword">const</span> approvalThreshold{' '}
                <span className="sprout-syntax-punctuation">=</span>{' '}
                <span className="sprout-syntax-constant">25_000</span>
                <span className="sprout-syntax-punctuation">;</span>
              </span>
            </div>
            <div className="appearance-sample-code-line">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">16</span>
              <span className="appearance-diff-sign" />
              <span className="appearance-sample-code-text">
                <span className="sprout-syntax-keyword">export function</span>{' '}
                <span className="sprout-syntax-function">needsFinanceSignOff</span>
                <span className="sprout-syntax-punctuation">(</span>
                <span className="sprout-syntax-parameter">amount</span>
                <span className="sprout-syntax-punctuation">: </span>
                <span className="sprout-syntax-parameter">number</span>
                <span className="sprout-syntax-punctuation">, </span>
                <span className="sprout-syntax-parameter">region</span>
                <span className="sprout-syntax-punctuation"> = </span>
                <span className="sprout-syntax-string">&quot;north-america&quot;</span>
                <span className="sprout-syntax-punctuation">) {'{'}</span>
              </span>
            </div>
            <div className="appearance-sample-code-line">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">17</span>
              <span className="appearance-diff-sign" />
              <span className="appearance-sample-code-text">
                {'  '}
                <span className="sprout-syntax-keyword">return</span> amount{' '}
                <span className="sprout-syntax-punctuation">&gt;=</span> approvalThreshold{' '}
                <span className="sprout-syntax-punctuation">&amp;&amp;</span> region{' '}
                <span className="sprout-syntax-punctuation">!==</span>{' '}
                <span className="sprout-syntax-string">&quot;sandbox&quot;</span>
                <span className="sprout-syntax-punctuation">;</span>
              </span>
            </div>
            <div className="appearance-sample-code-line">
              <span className="appearance-diff-bar" />
              <span className="appearance-diff-num">18</span>
              <span className="appearance-diff-sign" />
              <span className="appearance-sample-code-text">
                <span className="sprout-syntax-punctuation">{'}'}</span>
              </span>
            </div>
          </div>

          <div className="appearance-sample-terminal" data-wrap={prefs.codeLineWrap ? 'true' : 'false'}>
            <div className="appearance-sample-terminal-header">
              <span className="inline-flex items-center gap-1.5">
                <TerminalIcon size={12} aria-hidden="true" />
                <span>Terminal</span>
              </span>
              <span className="appearance-sample-terminal-status">
                <CheckIcon size={12} aria-hidden="true" />
                <span>142 ms · 2 queued</span>
              </span>
            </div>
            <div className="appearance-sample-terminal-body">
              <span className="sprout-syntax-comment">$</span> <span className="sprout-syntax-function">tulipfarm</span>{' '}
              <span className="sprout-syntax-keyword">run</span>{' '}
              <span className="sprout-syntax-constant">renewal-gate</span>{' '}
              <span className="sprout-syntax-parameter">--dry-run</span>{' '}
              <span className="sprout-syntax-parameter">--workspace</span>
              <span className="sprout-syntax-punctuation">=</span>
              <span className="sprout-syntax-string">acme-ops</span>{' '}
              <span className="sprout-syntax-parameter">--notify</span>
              <span className="sprout-syntax-punctuation">=</span>
              <span className="sprout-syntax-string">finance</span>
            </div>
          </div>
        </div>

        <div className="appearance-sample-footer">
          <span className="truncate">
            {uiFontLabel} · {chatFontLabel} · {codeFontLabel}
          </span>
          <span className="shrink-0">{codeThemeLabel}</span>
        </div>
      </div>
    </div>
  );
}

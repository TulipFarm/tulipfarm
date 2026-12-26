import { useEffect, useState } from 'react';
import { CheckIcon, GlobeIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { useAssistantName } from '@/features/chat/bud-context';
import {
  isDefaultAppearance,
  readAppearance,
  resetAppearance,
  saveAppearance,
  type AppearancePreferences,
} from '@/lib/appearance';
import {
  AccentSelect,
  ChatFontSelect,
  ChatFontSizeSelect,
  CodeFontSelect,
  CodeFontSizeSelect,
  CodeWrapSwitch,
  ColorModeThumbnails,
  DarkCodeThemeSelect,
  InterfaceFontSelect,
  InterfaceScaleSelect,
  LightCodeThemeSelect,
  ReduceMotionToggle,
} from '@/features/appearance/controls';
import { WorkspaceSample } from '@/features/appearance/preview';

export function AppearanceSettingsPage() {
  const assistantName = useAssistantName();
  const [prefs, setPrefs] = useState<AppearancePreferences>(readAppearance);
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    if (!restored) return;
    const timer = window.setTimeout(() => setRestored(false), 2000);
    return () => window.clearTimeout(timer);
  }, [restored]);

  function update<K extends keyof AppearancePreferences>(key: K, value: AppearancePreferences[K]) {
    const next = { ...prefs, [key]: value };
    setPrefs(next);
    setRestored(false);
    saveAppearance(next);
  }

  function handleReset() {
    setPrefs(resetAppearance());
    setRestored(true);
  }

  return (
    <PageContent>
      <PageHeader titleId="appearance-heading" focusable title="Appearance" />
      <div className="appearance-page space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4 pt-2">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <p aria-hidden="true" className="text-xl font-semibold tracking-tight text-foreground">
                Appearance
              </p>
              <Badge variant="secondary">
                <GlobeIcon size="xs" aria-hidden="true" />
                All workspaces · This browser
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">
              Customize color mode, accent, fonts, and code themes across all workspaces in this browser.
            </p>
          </div>
          <div className="flex items-center gap-2.5 pt-1">
            <span className="text-xs text-muted-foreground" role="status" aria-live="polite">
              {restored ? (
                <span className="inline-flex items-center gap-1">
                  <CheckIcon size={13} aria-hidden="true" />
                  Defaults restored
                </span>
              ) : null}
            </span>
            <Button variant="outline" size="sm" disabled={isDefaultAppearance(prefs)} onClick={handleReset}>
              Reset defaults
            </Button>
          </div>
        </div>

        <div className="appearance-split">
          <div className="space-y-6">
            <SettingsGroup title="Visual style" titleId="appearance-visual-heading">
              <SettingsRow label="Color mode" description="Use light or dark colors, or follow your system setting.">
                <ColorModeThumbnails value={prefs.colorMode} onChange={next => update('colorMode', next)} />
              </SettingsRow>
              <SettingsRow
                label="Accent"
                description="Set the color for highlights, focus rings, and selected controls."
              >
                <AccentSelect value={prefs.accent} onChange={next => update('accent', next)} />
              </SettingsRow>
              <SettingsRow label="Reduce motion" description="Reduce animations or match your system.">
                <ReduceMotionToggle value={prefs.reduceMotion} onChange={next => update('reduceMotion', next)} />
              </SettingsRow>
            </SettingsGroup>

            <SettingsGroup title="Typography" titleId="appearance-typography-heading">
              <SettingsRow label="Interface font" description="Applies to navigation, headings, tables, and controls.">
                <InterfaceFontSelect value={prefs.interfaceFont} onChange={next => update('interfaceFont', next)} />
              </SettingsRow>
              <SettingsRow label="Interface size" description="Adjusts overall control and label density.">
                <InterfaceScaleSelect value={prefs.interfaceScale} onChange={next => update('interfaceScale', next)} />
              </SettingsRow>
              <SettingsRow
                label="Chat font"
                description={`Used for ${assistantName} replies and long-form reading in conversations.`}
              >
                <ChatFontSelect value={prefs.chatFont} onChange={next => update('chatFont', next)} />
              </SettingsRow>
              <SettingsRow label="Chat font size" description="Reading size for conversation messages.">
                <ChatFontSizeSelect value={prefs.chatFontSize} onChange={next => update('chatFontSize', next)} />
              </SettingsRow>
            </SettingsGroup>

            <SettingsGroup title="Code" titleId="appearance-code-heading">
              <SettingsRow label="Light code theme" description="Syntax palette used for code and diffs in light mode.">
                <LightCodeThemeSelect value={prefs.codeThemeLight} onChange={next => update('codeThemeLight', next)} />
              </SettingsRow>
              <SettingsRow
                label="Dark code theme"
                description="Syntax palette used for code and diffs in dim and dark modes."
              >
                <DarkCodeThemeSelect value={prefs.codeThemeDark} onChange={next => update('codeThemeDark', next)} />
              </SettingsRow>
              <SettingsRow
                label="Code font"
                description="Monospace font for code blocks, open files, diffs, and terminal."
              >
                <CodeFontSelect value={prefs.codeFont} onChange={next => update('codeFont', next)} />
              </SettingsRow>
              <SettingsRow
                label="Code font size"
                description="Applies to open files, diffs, code blocks, command output, and the terminal."
              >
                <CodeFontSizeSelect value={prefs.codeFontSize} onChange={next => update('codeFontSize', next)} />
              </SettingsRow>
              <SettingsRow label="Wrap long lines" description="Soft-wrap long lines instead of horizontal scrolling.">
                <CodeWrapSwitch checked={prefs.codeLineWrap} onChange={next => update('codeLineWrap', next)} />
              </SettingsRow>
            </SettingsGroup>
          </div>

          <div className="appearance-sticky-sample">
            <WorkspaceSample prefs={prefs} />
          </div>
        </div>
      </div>
    </PageContent>
  );
}

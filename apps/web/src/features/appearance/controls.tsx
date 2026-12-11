import type { ReactNode } from 'react';
import { MoonIcon, SunIcon } from '@tulipfarm/icons';
import { Label } from '@tulipfarm/sprout/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Switch } from '@tulipfarm/sprout/switch';
import { RadioGroup, RadioGroupItem } from '@tulipfarm/sprout/radio-group';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import {
  accentOptions,
  chatFontOptions,
  chatFontSizeOptions,
  codeFontOptions,
  codeFontSizeOptions,
  darkCodeThemeOptions,
  interfaceFontOptions,
  interfaceScaleOptions,
  lightCodeThemeOptions,
  reduceMotionModes,
  type AccentColor,
  type ChatFont,
  type ChatFontSize,
  type CodeFont,
  type CodeFontSize,
  type ColorMode,
  type DarkCodeTheme,
  type InterfaceFont,
  type InterfaceScale,
  type LightCodeTheme,
  type OptionMeta,
  type ReduceMotionMode,
} from '@/lib/appearance';
import { themes } from '@/lib/theme';

function matchValue<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.find(item => item === value);
}

function OptionSelect<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  renderValue,
  renderItem,
}: {
  ariaLabel: string;
  value: T;
  options: readonly OptionMeta<T>[];
  onChange: (next: T) => void;
  renderValue?: (option: OptionMeta<T>) => ReactNode;
  renderItem?: (option: OptionMeta<T>) => ReactNode;
}) {
  const active = options.find(option => option.value === value) ?? options[0]!;
  return (
    <div className="appearance-select">
      <Select
        value={value}
        onValueChange={next => {
          const found = options.find(option => option.value === next);
          if (found) onChange(found.value);
        }}
      >
        <SelectTrigger aria-label={ariaLabel}>
          <SelectValue>{renderValue ? renderValue(active) : active.label}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map(option => (
            <SelectItem key={option.value} value={option.value}>
              {renderItem ? renderItem(option) : option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function ColorModeThumbnails({ value, onChange }: { value: ColorMode; onChange: (next: ColorMode) => void }) {
  return (
    <RadioGroup
      aria-label="Color mode"
      value={value}
      onValueChange={next => {
        const matched = matchValue(themes, next);
        if (matched) onChange(matched);
      }}
    >
      <div className="appearance-mode-grid">
        {(
          [
            { id: 'system', label: 'System' },
            { id: 'light', label: 'Light' },
            { id: 'dim', label: 'Dim' },
            { id: 'dark', label: 'Dark' },
          ] as const
        ).map(item => (
          <Label key={item.id}>
            <span className="appearance-mode-option" data-selected={value === item.id ? 'true' : 'false'}>
              <span className="sr-only">
                <RadioGroupItem value={item.id} />
              </span>
              <span className="appearance-mode-thumb" aria-hidden="true">
                {item.id === 'system' ? (
                  <>
                    <span className="appearance-mode-half">
                      <MiniPane tone="light" />
                    </span>
                    <span className="appearance-mode-half">
                      <MiniPane tone="dark" />
                    </span>
                  </>
                ) : (
                  <MiniPane tone={item.id} />
                )}
              </span>
              <span className="appearance-mode-label">{item.label}</span>
            </span>
          </Label>
        ))}
      </div>
    </RadioGroup>
  );
}

function MiniPane({ tone }: { tone: 'light' | 'dim' | 'dark' }) {
  return (
    <span className="appearance-mode-pane" data-tone={tone}>
      <span className="appearance-mode-rail">
        <span className="appearance-mode-dot" />
        <span className="appearance-mode-line" />
        <span className="appearance-mode-line" data-short="true" />
      </span>
      <span className="appearance-mode-body">
        <span className="appearance-mode-line" />
        <span className="appearance-mode-line" data-short="true" />
        <span className="appearance-mode-line" data-accent="true" />
      </span>
    </span>
  );
}

export function AccentSelect({ value, onChange }: { value: AccentColor; onChange: (next: AccentColor) => void }) {
  const renderOption = (option: OptionMeta<AccentColor>) => (
    <span className="inline-flex items-center gap-2">
      <span className="appearance-swatch" data-swatch={option.value} aria-hidden="true" />
      <span>{option.label}</span>
    </span>
  );
  return (
    <OptionSelect
      ariaLabel="Accent color"
      value={value}
      options={accentOptions}
      onChange={onChange}
      renderValue={renderOption}
      renderItem={renderOption}
    />
  );
}

export function InterfaceFontSelect({
  value,
  onChange,
}: {
  value: InterfaceFont;
  onChange: (next: InterfaceFont) => void;
}) {
  const renderOption = (option: OptionMeta<InterfaceFont>) => (
    <span data-font-sample={option.value}>{option.label}</span>
  );
  return (
    <OptionSelect
      ariaLabel="Interface font"
      value={value}
      options={interfaceFontOptions}
      onChange={onChange}
      renderValue={renderOption}
      renderItem={renderOption}
    />
  );
}

export function InterfaceScaleSelect({
  value,
  onChange,
}: {
  value: InterfaceScale;
  onChange: (next: InterfaceScale) => void;
}) {
  return <OptionSelect ariaLabel="Interface size" value={value} options={interfaceScaleOptions} onChange={onChange} />;
}

export function ChatFontSelect({ value, onChange }: { value: ChatFont; onChange: (next: ChatFont) => void }) {
  const renderOption = (option: OptionMeta<ChatFont>) => <span data-font-sample={option.value}>{option.label}</span>;
  return (
    <OptionSelect
      ariaLabel="Chat font"
      value={value}
      options={chatFontOptions}
      onChange={onChange}
      renderValue={renderOption}
      renderItem={renderOption}
    />
  );
}

export function ChatFontSizeSelect({
  value,
  onChange,
}: {
  value: ChatFontSize;
  onChange: (next: ChatFontSize) => void;
}) {
  return <OptionSelect ariaLabel="Chat font size" value={value} options={chatFontSizeOptions} onChange={onChange} />;
}

export function CodeFontSelect({ value, onChange }: { value: CodeFont; onChange: (next: CodeFont) => void }) {
  const renderOption = (option: OptionMeta<CodeFont>) => (
    <span data-font-sample={`code-${option.value}`}>{option.label}</span>
  );
  return (
    <OptionSelect
      ariaLabel="Code font"
      value={value}
      options={codeFontOptions}
      onChange={onChange}
      renderValue={renderOption}
      renderItem={renderOption}
    />
  );
}

export function CodeFontSizeSelect({
  value,
  onChange,
}: {
  value: CodeFontSize;
  onChange: (next: CodeFontSize) => void;
}) {
  return <OptionSelect ariaLabel="Code font size" value={value} options={codeFontSizeOptions} onChange={onChange} />;
}

export function LightCodeThemeSelect({
  value,
  onChange,
}: {
  value: LightCodeTheme;
  onChange: (next: LightCodeTheme) => void;
}) {
  return (
    <OptionSelect
      ariaLabel="Light code theme"
      value={value}
      options={lightCodeThemeOptions}
      onChange={onChange}
      renderValue={option => (
        <span className="inline-flex items-center gap-2">
          <SunIcon size={13} aria-hidden="true" />
          <span>{option.label}</span>
        </span>
      )}
    />
  );
}

export function DarkCodeThemeSelect({
  value,
  onChange,
}: {
  value: DarkCodeTheme;
  onChange: (next: DarkCodeTheme) => void;
}) {
  return (
    <OptionSelect
      ariaLabel="Dark code theme"
      value={value}
      options={darkCodeThemeOptions}
      onChange={onChange}
      renderValue={option => (
        <span className="inline-flex items-center gap-2">
          <MoonIcon size={13} aria-hidden="true" />
          <span>{option.label}</span>
        </span>
      )}
    />
  );
}

export function CodeWrapSwitch({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return <Switch aria-label="Wrap long lines in code blocks" checked={checked} onCheckedChange={onChange} />;
}

export function ReduceMotionToggle({
  value,
  onChange,
}: {
  value: ReduceMotionMode;
  onChange: (next: ReduceMotionMode) => void;
}) {
  return (
    <ToggleGroup
      aria-label="Reduce motion"
      value={[value]}
      onValueChange={values => {
        const matched = matchValue(reduceMotionModes, values[0]);
        if (matched) onChange(matched);
      }}
      size="sm"
    >
      <ToggleGroupItem value="system">System</ToggleGroupItem>
      <ToggleGroupItem value="on">On</ToggleGroupItem>
      <ToggleGroupItem value="off">Off</ToggleGroupItem>
    </ToggleGroup>
  );
}

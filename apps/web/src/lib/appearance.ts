import { applyTheme, readTheme, saveTheme, type Theme } from './theme.ts';

export type ColorMode = Theme;

export const accentColors = ['tulipfarm', 'neutral', 'blue', 'violet', 'emerald', 'amber', 'rose'] as const;
export type AccentColor = (typeof accentColors)[number];

export const reduceMotionModes = ['system', 'on', 'off'] as const;
export type ReduceMotionMode = (typeof reduceMotionModes)[number];

export const interfaceFonts = ['inter', 'system', 'geist', 'plus-jakarta'] as const;
export type InterfaceFont = (typeof interfaceFonts)[number];

export const interfaceScales = ['compact', 'default', 'comfortable'] as const;
export type InterfaceScale = (typeof interfaceScales)[number];

export const chatFonts = ['source-serif', 'match', 'newsreader', 'system'] as const;
export type ChatFont = (typeof chatFonts)[number];

export const chatFontSizes = ['14', '15', '16', '18'] as const;
export type ChatFontSize = (typeof chatFontSizes)[number];

export const codeFonts = ['system', 'jetbrains', 'fira', 'ibm-plex'] as const;
export type CodeFont = (typeof codeFonts)[number];

export const codeFontSizes = ['12', '13', '14', '15', '16'] as const;
export type CodeFontSize = (typeof codeFontSizes)[number];

export const lightCodeThemes = [
  'tulipfarm-light',
  'github-light',
  'one-light',
  'solarized-light',
  'rose-pine-dawn',
] as const;
export type LightCodeTheme = (typeof lightCodeThemes)[number];

export const darkCodeThemes = ['tulipfarm-dark', 'github-dark', 'one-dark', 'dracula', 'catppuccin-mocha'] as const;
export type DarkCodeTheme = (typeof darkCodeThemes)[number];

export interface AppearancePreferences {
  colorMode: ColorMode;
  accent: AccentColor;
  reduceMotion: ReduceMotionMode;
  interfaceFont: InterfaceFont;
  interfaceScale: InterfaceScale;
  chatFont: ChatFont;
  chatFontSize: ChatFontSize;
  codeFont: CodeFont;
  codeFontSize: CodeFontSize;
  codeThemeLight: LightCodeTheme;
  codeThemeDark: DarkCodeTheme;
  codeLineWrap: boolean;
}

export const defaultAppearance: AppearancePreferences = {
  colorMode: 'system',
  accent: 'tulipfarm',
  reduceMotion: 'system',
  interfaceFont: 'inter',
  interfaceScale: 'default',
  chatFont: 'source-serif',
  chatFontSize: '16',
  codeFont: 'system',
  codeFontSize: '13',
  codeThemeLight: 'tulipfarm-light',
  codeThemeDark: 'tulipfarm-dark',
  codeLineWrap: false,
};

export interface OptionMeta<T extends string> {
  value: T;
  label: string;
  description: string;
}

export const accentOptions: OptionMeta<AccentColor>[] = [
  { value: 'tulipfarm', label: 'TulipFarm', description: 'Default green accent' },
  { value: 'neutral', label: 'Neutral', description: 'High-contrast monochrome' },
  { value: 'blue', label: 'Blue', description: 'Crisp cobalt highlight' },
  { value: 'violet', label: 'Violet', description: 'Rich iris accent' },
  { value: 'emerald', label: 'Emerald', description: 'Deep teal-green' },
  { value: 'amber', label: 'Amber', description: 'Warm golden ochre' },
  { value: 'rose', label: 'Rose', description: 'Vibrant crimson-rose' },
];

export const interfaceFontOptions: OptionMeta<InterfaceFont>[] = [
  { value: 'inter', label: 'Inter', description: 'Default clean geometric sans' },
  { value: 'system', label: 'System', description: 'Native OS interface font' },
  { value: 'geist', label: 'Geist', description: 'Sharp modernist sans' },
  { value: 'plus-jakarta', label: 'Plus Jakarta Sans', description: 'Warm rounded humanist sans' },
];

export const interfaceScaleOptions: OptionMeta<InterfaceScale>[] = [
  { value: 'compact', label: 'Compact', description: 'Tighter labels and controls' },
  { value: 'default', label: 'Default', description: 'Balanced density' },
  { value: 'comfortable', label: 'Comfortable', description: 'Larger, easier to scan' },
];

export const chatFontOptions: OptionMeta<ChatFont>[] = [
  { value: 'source-serif', label: 'Source Serif 4', description: 'Default editorial reading serif' },
  { value: 'match', label: 'Match interface', description: 'Use your interface font in chat' },
  { value: 'newsreader', label: 'Newsreader', description: 'Refined long-form serif' },
  { value: 'system', label: 'System', description: 'Native OS sans-serif' },
];

export const chatFontSizeOptions: OptionMeta<ChatFontSize>[] = [
  { value: '14', label: 'Small · 14 px', description: 'Compact reading' },
  { value: '15', label: 'Medium · 15 px', description: 'Slightly denser' },
  { value: '16', label: 'Default · 16 px', description: 'Standard reading size' },
  { value: '18', label: 'Large · 18 px', description: 'Relaxed reading' },
];

export const codeFontOptions: OptionMeta<CodeFont>[] = [
  { value: 'system', label: 'System Mono', description: 'SF Mono / Menlo / Consolas' },
  { value: 'jetbrains', label: 'JetBrains Mono', description: 'Tall x-height coding mono' },
  { value: 'fira', label: 'Fira Code', description: 'Crisp technical monospace' },
  { value: 'ibm-plex', label: 'IBM Plex Mono', description: 'Structured editorial mono' },
];

export const codeFontSizeOptions: OptionMeta<CodeFontSize>[] = [
  { value: '12', label: '12 px', description: 'Dense code view' },
  { value: '13', label: 'Default · 13 px', description: 'Standard code size' },
  { value: '14', label: '14 px', description: 'Comfortable code view' },
  { value: '15', label: '15 px', description: 'Larger code view' },
  { value: '16', label: '16 px', description: 'Presentation size' },
];

export const lightCodeThemeOptions: OptionMeta<LightCodeTheme>[] = [
  { value: 'tulipfarm-light', label: 'TulipFarm Light', description: 'Clean neutral with crisp tokens' },
  { value: 'github-light', label: 'GitHub Light', description: 'Classic high-contrast light' },
  { value: 'one-light', label: 'One Light', description: 'Soft paper-gray background' },
  { value: 'solarized-light', label: 'Solarized Light', description: 'Warm cream low-glare palette' },
  { value: 'rose-pine-dawn', label: 'Rosé Pine Dawn', description: 'Muted rose & pine tones' },
];

export const darkCodeThemeOptions: OptionMeta<DarkCodeTheme>[] = [
  { value: 'tulipfarm-dark', label: 'TulipFarm Dark', description: 'Deep charcoal with vivid tokens' },
  { value: 'github-dark', label: 'GitHub Dark', description: 'Slate dark with sky & coral' },
  { value: 'one-dark', label: 'One Dark', description: 'Atom-inspired balanced dark' },
  { value: 'dracula', label: 'Dracula', description: 'Rich violet & neon accents' },
  { value: 'catppuccin-mocha', label: 'Catppuccin Mocha', description: 'Warm pastel dark surface' },
];

const storageKey = 'tulipfarm.appearance';

function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return allowed.some(item => item === value) ? (value as T) : fallback;
}

export function readAppearance(): AppearancePreferences {
  const colorMode = readTheme();
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return { ...defaultAppearance, colorMode };
    const parsed = JSON.parse(raw) as Partial<Record<keyof AppearancePreferences, unknown>>;
    return {
      colorMode,
      accent: pick(accentColors, parsed.accent, defaultAppearance.accent),
      reduceMotion: pick(reduceMotionModes, parsed.reduceMotion, defaultAppearance.reduceMotion),
      interfaceFont: pick(interfaceFonts, parsed.interfaceFont, defaultAppearance.interfaceFont),
      interfaceScale: pick(interfaceScales, parsed.interfaceScale, defaultAppearance.interfaceScale),
      chatFont: pick(chatFonts, parsed.chatFont, defaultAppearance.chatFont),
      chatFontSize: pick(chatFontSizes, parsed.chatFontSize, defaultAppearance.chatFontSize),
      codeFont: pick(codeFonts, parsed.codeFont, defaultAppearance.codeFont),
      codeFontSize: pick(codeFontSizes, parsed.codeFontSize, defaultAppearance.codeFontSize),
      codeThemeLight: pick(lightCodeThemes, parsed.codeThemeLight, defaultAppearance.codeThemeLight),
      codeThemeDark: pick(darkCodeThemes, parsed.codeThemeDark, defaultAppearance.codeThemeDark),
      codeLineWrap: typeof parsed.codeLineWrap === 'boolean' ? parsed.codeLineWrap : defaultAppearance.codeLineWrap,
    };
  } catch {
    return { ...defaultAppearance, colorMode };
  }
}

export function applyAppearance(prefs: AppearancePreferences): void {
  applyTheme(prefs.colorMode);
  const root = document.documentElement;
  root.dataset.accent = prefs.accent;
  root.dataset.reduceMotion = prefs.reduceMotion;
  root.dataset.interfaceFont = prefs.interfaceFont;
  root.dataset.interfaceScale = prefs.interfaceScale;
  root.dataset.chatFont = prefs.chatFont;
  root.dataset.chatSize = prefs.chatFontSize;
  root.dataset.codeFont = prefs.codeFont;
  root.dataset.codeSize = prefs.codeFontSize;
  root.dataset.codeThemeLight = prefs.codeThemeLight;
  root.dataset.codeThemeDark = prefs.codeThemeDark;
  root.dataset.codeWrap = prefs.codeLineWrap ? 'true' : 'false';
}

export function saveAppearance(prefs: AppearancePreferences): void {
  saveTheme(prefs.colorMode);
  applyAppearance(prefs);
  try {
    const { colorMode: _, ...rest } = prefs;
    localStorage.setItem(storageKey, JSON.stringify(rest));
  } catch {
    return;
  }
}

export function resetAppearance(): AppearancePreferences {
  saveAppearance(defaultAppearance);
  return { ...defaultAppearance };
}

export function isDefaultAppearance(prefs: AppearancePreferences): boolean {
  return (Object.keys(defaultAppearance) as Array<keyof AppearancePreferences>).every(
    key => prefs[key] === defaultAppearance[key],
  );
}

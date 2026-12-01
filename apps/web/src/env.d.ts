interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_WEBSITE_URL?: string;
  readonly VITE_DOCS_URL?: string;
  readonly VITE_SUPPORT_EMAIL?: string;
  readonly VITE_TULIPFARM_WEB_EXTENSIONS?: string;
}

declare module 'virtual:tulipfarm-web-extensions' {
  import type { WebExtension } from '@tulipfarm/extensions/web';
  import type { WebSlots } from '@/extensions';
  const extensions: readonly WebExtension<WebSlots>[];
  export default extensions;
}

declare module 'virtual:emoji-glyphs' {
  const glyphs: Readonly<Record<string, string>>;
  export default glyphs;
}

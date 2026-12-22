import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  defaultAppearance,
  isDefaultAppearance,
  readAppearance,
  resetAppearance,
  saveAppearance,
} from '../src/lib/appearance.ts';
import { saveTheme } from '../src/lib/theme.ts';

function installFakeBrowser() {
  const store = new Map<string, string>();
  const classes = new Set<string>();
  const dataset: Record<string, string | undefined> = {};

  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    },
  });

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: {
        dataset,
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
              return classes.has(name);
            }
            if (force) classes.add(name);
            else classes.delete(name);
            return force;
          },
          contains: (name: string) => classes.has(name),
        },
      },
    },
  });

  return { store, classes, dataset };
}

let env: ReturnType<typeof installFakeBrowser>;

beforeEach(() => {
  env = installFakeBrowser();
});

test('colorMode stays in sync when saveTheme is called outside the Appearance page', () => {
  saveAppearance({ ...defaultAppearance, colorMode: 'dim', accent: 'blue' });
  assert.equal(env.dataset.darkTone, 'dim');
  assert.equal(env.classes.has('dark'), true);

  saveTheme('light');
  const next = readAppearance();
  assert.equal(next.colorMode, 'light');
  assert.equal(next.accent, 'blue');
  assert.equal(env.dataset.darkTone, undefined);
  assert.equal(env.classes.has('dark'), false);
});

test('dim and dark modes set distinct darkTone values and persist reduceMotion', () => {
  saveAppearance({ ...defaultAppearance, colorMode: 'dark', reduceMotion: 'on' });
  assert.equal(env.dataset.darkTone, 'black');
  assert.equal(env.dataset.reduceMotion, 'on');
  assert.equal(isDefaultAppearance(readAppearance()), false);

  const restored = resetAppearance();
  assert.deepEqual(restored, defaultAppearance);
  assert.equal(env.dataset.reduceMotion, 'system');
  assert.equal(isDefaultAppearance(readAppearance()), true);
});

test('corrupted or unknown stored appearance values fall back to defaults', () => {
  env.store.set('tulipfarm.appearance', '{"accent":"neon","reduceMotion":"turbo","codeLineWrap":"yes"}');
  const prefs = readAppearance();
  assert.equal(prefs.accent, defaultAppearance.accent);
  assert.equal(prefs.reduceMotion, defaultAppearance.reduceMotion);
  assert.equal(prefs.codeLineWrap, defaultAppearance.codeLineWrap);
});

test('saved fonts that are no longer offered move to the defaults and keep the other settings', () => {
  env.store.set(
    'tulipfarm.appearance',
    JSON.stringify({
      accent: 'blue',
      interfaceFont: 'plus-jakarta',
      chatFont: 'source-serif',
      codeFont: 'system',
      codeFontSize: '15',
    }),
  );
  const moved = readAppearance();
  assert.equal(moved.interfaceFont, defaultAppearance.interfaceFont);
  assert.equal(moved.chatFont, defaultAppearance.chatFont);
  assert.equal(moved.codeFont, defaultAppearance.codeFont);
  assert.equal(moved.accent, 'blue');
  assert.equal(moved.codeFontSize, '15');
});

import { apiOrigin } from './auth';

const pausedKey = 'tulipfarm.devAutoSignIn';

export function pauseDevAutoSignIn() {
  if (import.meta.env.DEV) sessionStorage.setItem(pausedKey, 'paused');
}

export async function devAutoSignIn(destination: string) {
  if (!import.meta.env.DEV || sessionStorage.getItem(pausedKey)) return;
  try {
    const response = await fetch(`${apiOrigin}/v1/auth/options`, { credentials: 'omit', cache: 'no-store' });
    if (!response.ok || (await response.json())?.devAutoSignIn !== true) return;
  } catch {
    return;
  }
  const url = new URL(`${apiOrigin}/v1/dev/session`, window.location.origin);
  url.searchParams.set('redirect', destination);
  window.location.replace(url);
  await new Promise(() => {});
}

import { apiOrigin } from './auth';

const pausedKey = 'tulipfarm.devAutoSignIn';

export function pauseDevAutoSignIn() {
  sessionStorage.setItem(pausedKey, 'paused');
}

export async function devAutoSignIn(destination: string) {
  if (sessionStorage.getItem(pausedKey)) return;
  let options: { devAutoSignIn?: boolean; localAutoSignIn?: boolean } | null = null;
  try {
    const response = await fetch(`${apiOrigin}/v1/auth/options`, { credentials: 'omit', cache: 'no-store' });
    if (!response.ok) return;
    options = await response.json();
  } catch {
    return;
  }
  const sessionPath =
    import.meta.env.DEV && options?.devAutoSignIn === true
      ? '/v1/dev/session'
      : options?.localAutoSignIn === true
        ? '/v1/local/session'
        : null;
  if (!sessionPath) return;
  const url = new URL(`${apiOrigin}${sessionPath}`, window.location.origin);
  url.searchParams.set('redirect', destination);
  window.location.replace(url);
  await new Promise(() => {});
}

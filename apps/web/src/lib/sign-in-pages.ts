declare global {
  interface Window {
    __tfStyles?: () => Promise<void>;
  }
}

export const signInPages: Record<string, string[]> = {
  '/login': ['/src/pages/login.tsx'],
  '/register': ['/src/route-pages.ts', '/src/pages/auth.tsx'],
  '/login/forgot-password': ['/src/route-pages.ts', '/src/pages/password.tsx'],
  '/login/reset-password': ['/src/route-pages.ts', '/src/pages/password.tsx'],
};

export function isSignInPage(pathname: string) {
  return Object.hasOwn(signInPages, pathname.replace(/\/+$/, ''));
}

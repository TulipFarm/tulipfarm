export function resolveApiOrigin(configured: string | undefined, development: boolean, sameOrigin?: string) {
  const override = development ? (globalThis as { __TF_API_ORIGIN__?: string }).__TF_API_ORIGIN__ : undefined;
  return override || configured || (development ? 'http://localhost:3001' : sameOrigin);
}

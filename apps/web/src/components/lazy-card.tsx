import {
  createElement,
  lazy,
  Suspense,
  useEffect,
  useReducer,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from 'react';

const Unavailable = () => null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyCard<C extends ComponentType<any>>(
  load: () => Promise<C>,
  fallback?: (props: ComponentProps<C>) => ReactNode,
): C & { preload: () => Promise<void> } {
  let loaded: C | undefined;
  const loader = () =>
    lazy<ComponentType<ComponentProps<C>>>(async () => {
      try {
        loaded = await load();
        return { default: loaded as ComponentType<ComponentProps<C>> };
      } catch {
        Card = loader();
        return { default: (fallback ?? Unavailable) as ComponentType<ComponentProps<C>> };
      }
    });
  let Card = loader();
  function LazyCard(props: ComponentProps<C>) {
    const [, retry] = useReducer((attempt: number) => attempt + 1, 0);
    const [ready] = useState(() => loaded);
    useEffect(() => {
      window.addEventListener('online', retry);
      return () => window.removeEventListener('online', retry);
    }, []);
    if (ready) return createElement(ready, props);
    return <Suspense fallback={fallback?.(props) ?? null}>{createElement(Card, props)}</Suspense>;
  }
  LazyCard.preload = () =>
    load().then(
      component => void (loaded ??= component),
      () => {},
    );
  return LazyCard as unknown as C & { preload: () => Promise<void> };
}

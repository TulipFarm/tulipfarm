import { useCallback } from 'react';
import { featureReadOptions, type FeatureReadOptions } from './options';
import { freshness } from './policy';
import { useFeatureContext } from './provider';

const intentFreshness = 10_000;

export function usePrefetchRead() {
  const { runtime, scope, current } = useFeatureContext();
  return useCallback(
    <T>(input: FeatureReadOptions<T>) => {
      const options = featureReadOptions(runtime, scope, input, current);
      if (!options.enabled) return;
      const staleTime = Math.max(input.staleTime ?? freshness.ordinary, intentFreshness);
      void runtime.client.prefetchQuery({ ...options, staleTime }).then(() => {
        if (runtime.client.getQueryState(options.queryKey)?.status === 'error')
          runtime.client.removeQueries({ queryKey: options.queryKey, exact: true });
      });
    },
    [runtime, scope, current],
  );
}

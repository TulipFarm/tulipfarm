import { useEffect } from 'react';
import { useSearch } from '@tanstack/react-router';
import { GuidedOnboarding } from '@/features/onboarding/guided-onboarding';

export function HelloPage() {
  const { prompt } = useSearch({ from: '/hello' });

  useEffect(() => {
    document.title = 'TulipFarm';
  }, []);

  return <GuidedOnboarding mode="fresh-user" initialPrompt={prompt ?? null} />;
}

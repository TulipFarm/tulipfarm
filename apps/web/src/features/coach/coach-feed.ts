import type { CoachCard, CoachState, CoachStep } from '@tulipfarm/recommendations/coach-contracts';

export interface PartitionedCoachFeed {
  remainingStarterSteps: CoachStep[];
  attentionCards: CoachCard[];
  suggestionCards: CoachCard[];
  questionCards: CoachCard[];
}

export function partitionCoachFeed(data: CoachState | null | undefined): PartitionedCoachFeed {
  const allCards = data?.cards ?? [];
  const remainingStarterSteps = data ? data.starter.filter(step => !step.completed) : [];
  const starterFingerprints = new Set(remainingStarterSteps.map(step => step.card.fingerprint));
  const starterTitles = new Set(remainingStarterSteps.map(step => step.label.trim().toLowerCase()));

  const attentionCards: CoachCard[] = [];
  const suggestionCards: CoachCard[] = [];
  const questionCards: CoachCard[] = [];

  for (const card of allCards) {
    if (card.category === 'attention') {
      attentionCards.push(card);
    } else if (card.kind === 'question') {
      questionCards.push(card);
    } else if (!starterFingerprints.has(card.fingerprint) && !starterTitles.has(card.title.trim().toLowerCase())) {
      suggestionCards.push(card);
    }
  }

  return { remainingStarterSteps, attentionCards, suggestionCards, questionCards };
}

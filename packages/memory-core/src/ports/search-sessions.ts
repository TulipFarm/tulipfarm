import type { RepositoryResult } from './repository-result.ts';

export interface SearchSessions {
  eligiblePublications(
    values: [membershipId: string, userId: string, kinds: string[], sources: string[], documents: string[]],
  ): Promise<RepositoryResult>;
  lapsedPublications?(
    values: [membershipId: string, userId: string, kinds: string[], sources: string[], documents: string[]],
  ): Promise<RepositoryResult>;
  readLive(values: [id: string, membershipId: string, userId: string]): Promise<RepositoryResult>;
  lockOwner(values: [membershipId: string]): Promise<RepositoryResult>;
  pruneExpired(): Promise<RepositoryResult>;
  countOwned(values: [membershipId: string]): Promise<RepositoryResult>;
  evictOldest(values: [membershipId: string]): Promise<RepositoryResult>;
  insert(
    values: [
      id: string,
      membershipId: string,
      userId: string,
      fingerprint: string,
      filters: unknown,
      candidates: string,
      mode: string,
      reason: string | null,
      coverage: string,
    ],
  ): Promise<RepositoryResult>;
  readOwned(values: [id: string, membershipId: string, userId: string]): Promise<RepositoryResult>;
  readPage(
    values: [
      membershipId: string,
      userId: string,
      kinds: string[],
      sources: string[],
      documents: string[],
      candidates: string,
      offset: number,
      remainingDocuments: string[],
    ],
  ): Promise<RepositoryResult>;
  readGaps?(values: [publicationIds: string[]]): Promise<RepositoryResult>;
}

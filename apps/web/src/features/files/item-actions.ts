import { useCallback } from 'react';
import { failedWrite } from '@/features/tables/request-state';
import { useFilesOptimism, type FilesApi, type FileSummary } from './api';

export type FileNotice =
  | { kind: 'done'; text: string; undo?: FileSummary }
  | { kind: 'failed'; text: string }
  | { kind: 'partial'; text: string; failures: { item: FileSummary; message: string }[] };

declare module '@tanstack/react-router' {
  interface HistoryState {
    trashedFile?: FileSummary;
  }
}

export const trashedNotice = (item: FileSummary): FileNotice => ({
  kind: 'done',
  text: `“${item.name}” moved to Trash.`,
  undo: item,
});

export function trashFailure(error: unknown, next: string) {
  const outcome = failedWrite(null, error);
  return outcome.kind === 'rejected'
    ? `${outcome.message} It wasn’t moved to Trash.`
    : `We couldn’t confirm whether it moved to Trash. ${next}`;
}

export function useSetTrashed(api: FilesApi) {
  const optimism = useFilesOptimism();
  return useCallback(
    async (item: FileSummary, trashed: boolean) => {
      const undo = await optimism(
        [item.id],
        () => null,
        section => (section === 'trash') !== trashed,
      );
      try {
        await api.trash(item.id, trashed);
      } catch (error) {
        undo();
        throw error;
      }
    },
    [api, optimism],
  );
}

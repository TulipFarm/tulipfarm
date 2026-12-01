import { lazy } from 'react';
import type { FileRenderers } from '@tulipfarm/sprout/file-viewer';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import OfficeFile from './office-file';

const SpreadsheetFile = lazy(() => import('./spreadsheet-file'));

export const fileRenderers: FileRenderers = {
  markdown: ({ text }) => <MessageResponse>{text}</MessageResponse>,
  sheet: ({ bytes, onRetry }) => <SpreadsheetFile bytes={bytes} onRetry={onRetry} />,
  office: ({ name, bytes, kind, onRetry }) => <OfficeFile name={name} bytes={bytes} kind={kind} onRetry={onRetry} />,
};

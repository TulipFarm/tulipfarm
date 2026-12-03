import type { ExecutionAccess } from '@tulipfarm/tables/execution';
import {
  bindTableSourceAuthorization,
  requireTableSources,
  requireTableFiles,
  requireTableImportReference,
} from '@tulipfarm/agents/table-sources';

export const tableExecutionAccess = {
  requireSources: requireTableSources,
  requireFiles: requireTableFiles,
  requireImportReference: requireTableImportReference,
  bindSourceAuthorization: bindTableSourceAuthorization,
} satisfies ExecutionAccess;

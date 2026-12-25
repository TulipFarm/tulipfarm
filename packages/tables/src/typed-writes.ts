const typedWritesVersion = 189;

export const recordsTypedWrites = (tx: object) =>
  'commonVersion' in tx && Number(tx.commonVersion) >= typedWritesVersion;

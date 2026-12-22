const renamed: Record<string, string> = {
  invoices: 'bills',
  'invoice-tracker': 'bill-tracker',
  'invoice-collections': 'bill-collections',
};

export const legacyBillKind = 'invoices';
export const legacyBillPackage = 'invoice-collections';
export const billWords = 'bill|invoice';

export function currentTerm(value: unknown): unknown {
  return typeof value === 'string' && Object.hasOwn(renamed, value) ? renamed[value] : value;
}

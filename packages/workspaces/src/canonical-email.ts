const gmailDomains = new Set(['gmail.com', 'googlemail.com']);
const plusAliasDomains = new Set([
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'fastmail.com',
]);

export function canonicalEmail(address: string) {
  const email = address.trim().toLowerCase();
  const [local = '', domain = ''] = email.split('@');
  if (gmailDomains.has(domain)) {
    const name = local.split('+')[0]!.replaceAll('.', '');
    return name ? `${name}@gmail.com` : email;
  }
  if (plusAliasDomains.has(domain)) {
    const name = local.split('+')[0]!;
    return name ? `${name}@${domain}` : email;
  }
  return email;
}

const plusAliasDomainsSql = [...plusAliasDomains].map(domain => `'${domain}'`).join(', ');

export function canonicalEmailSql(column: string) {
  return (
    `CASE WHEN split_part(${column}, '@', 2) IN ('gmail.com', 'googlemail.com') AND replace(split_part(split_part(${column}, '@', 1), '+', 1), '.', '') <> ''` +
    ` THEN replace(split_part(split_part(${column}, '@', 1), '+', 1), '.', '') || '@gmail.com'` +
    ` WHEN split_part(${column}, '@', 2) IN (${plusAliasDomainsSql}) AND split_part(split_part(${column}, '@', 1), '+', 1) <> ''` +
    ` THEN split_part(split_part(${column}, '@', 1), '+', 1) || '@' || split_part(${column}, '@', 2)` +
    ` ELSE ${column} END`
  );
}

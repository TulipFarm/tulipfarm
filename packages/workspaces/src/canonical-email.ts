const gmailDomains = new Set(['gmail.com', 'googlemail.com']);

export function canonicalEmail(address: string) {
  const email = address.trim().toLowerCase();
  const [local = '', domain = ''] = email.split('@');
  if (!gmailDomains.has(domain)) return email;
  const name = local.split('+')[0]!.replaceAll('.', '');
  return name ? `${name}@gmail.com` : email;
}

export function canonicalEmailSql(column: string) {
  return (
    `CASE WHEN split_part(${column}, '@', 2) IN ('gmail.com', 'googlemail.com') AND replace(split_part(split_part(${column}, '@', 1), '+', 1), '.', '') <> ''` +
    ` THEN replace(split_part(split_part(${column}, '@', 1), '+', 1), '.', '') || '@gmail.com' ELSE ${column} END`
  );
}

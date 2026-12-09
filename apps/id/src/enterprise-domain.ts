const DNS_DOMAIN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?![\s\S])/;

export function enterpriseDomain(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 253 || /[^A-Za-z0-9.-]/.test(value)) return null;
  const domain = value.toLowerCase();
  if (!DNS_DOMAIN.test(domain) || domain === 'gmail.com' || domain === 'googlemail.com') {
    return null;
  }
  return domain;
}

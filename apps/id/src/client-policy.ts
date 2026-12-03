import clients from '../clients.json';

type RefreshRevocationPolicy = 'rfc0032' | 'strict-per-grant';
const reviewed = new Map(clients.map(client => {
  const policy = client.refreshRevocationPolicy ?? 'rfc0032';
  if (policy !== 'rfc0032' && policy !== 'strict-per-grant') throw new Error('Unknown refresh revocation policy');
  return [client.clientId, policy] as const;
}));

export const seedClientId = (clientId: string) => `seed:${clientId}`;

/** Call with the resolved client, never the request's claimed client identity. */
export function refreshRevocationPolicy(client: { id?: string; clientId: string }): RefreshRevocationPolicy {
  return client.id === seedClientId(client.clientId) ? reviewed.get(client.clientId) ?? 'rfc0032' : 'rfc0032';
}

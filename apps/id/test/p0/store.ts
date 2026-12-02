// RFC 0106 spike only. The deployed Worker does not import this store.
export const reviewed = new Set(['brain-device-fixture', 'brain-cli-fixture']);
export const localResource = 'https://resource.example.test/org/personal/local-device';
export const remoteResource = 'https://resource.example.test/brain/test/agent';
export const otherOrgResource = 'https://resource.example.test/org/other/local-device';
export const scope = 'brain:agent offline_access';
export const issuer = 'https://issuer.example.test/api/auth';
export const methodClaim = 'https://id.automagik.si/sign_in_method';

export const schema = [
  'CREATE TABLE resource (aud TEXT PRIMARY KEY, org TEXT NOT NULL)',
  'CREATE TABLE client_resource (client TEXT, aud TEXT, PRIMARY KEY(client, aud))',
  'CREATE TABLE membership (sub TEXT, org TEXT, enabled INTEGER NOT NULL, PRIMARY KEY(sub, org))',
  `CREATE TABLE device_code (id TEXT PRIMARY KEY, client TEXT, org TEXT, aud TEXT, scope TEXT,
    jkt TEXT, exp INTEGER, sub TEXT, installation TEXT)`,
  `CREATE TABLE grant_state (id TEXT PRIMARY KEY, client TEXT, org TEXT, aud TEXT, scope TEXT,
    jkt TEXT, sub TEXT, installation TEXT, generation INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0,
    idle INTEGER NOT NULL, writer TEXT)`,
  'CREATE TABLE refresh (digest TEXT PRIMARY KEY, grant_id TEXT NOT NULL, generation INTEGER NOT NULL)',
  'CREATE TABLE proof_use (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL)',
  `CREATE TABLE enrolled (installation TEXT PRIMARY KEY, org TEXT, aud TEXT, sub TEXT, jkt TEXT,
    peer TEXT, instance TEXT, lane TEXT)`,
  `CREATE TABLE local_nonce (nonce TEXT PRIMARY KEY, sub TEXT, installation TEXT, action TEXT,
    issued INTEGER, used INTEGER DEFAULT 0)`,
];

export type Binding = { client: string; org: string; aud: string; scope: string; jkt: string };
type Grant = Binding & {
  id: string; sub: string; installation: string; generation: number; revoked: number; idle: number;
};
const idleSeconds = 30 * 24 * 3600;

async function digest(token: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class GrantStore {
  constructor(private db: D1Database) {}

  private sql(query: string, ...values: (string | number)[]) {
    return this.db.prepare(query).bind(...values);
  }

  async createCode(binding: Binding, now: number) {
    if (!reviewed.has(binding.client) || binding.scope !== scope || !binding.jkt) return null;
    const id = crypto.randomUUID();
    const { client, org, aud, jkt } = binding;
    const inserted = await this.sql(`INSERT INTO device_code (id,client,org,aud,scope,jkt,exp)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM client_resource c JOIN resource r USING (aud)
        WHERE c.client = ? AND r.aud = ? AND r.org = ?)`,
    id, client, org, aud, scope, jkt, now + 600, client, aud, org).run();
    return inserted.meta.changes === 1 ? id : null;
  }

  async approve(id: string, shown: Binding, sub: string, installation: string, now: number) {
    const { client, org, aud, scope, jkt } = shown;
    const result = await this.sql(`UPDATE device_code SET sub = ?, installation = ? WHERE id = ?
      AND sub IS NULL AND exp > ? AND client = ? AND org = ? AND aud = ? AND scope = ? AND jkt = ?
      AND EXISTS (SELECT 1 FROM membership m WHERE m.sub = ? AND m.org = device_code.org AND enabled = 1)`,
    sub, installation, id, now, client, org, aud, scope, jkt, sub).run();
    return result.meta.changes === 1;
  }

  async exchange(id: string, binding: Binding, now: number) {
    const grantId = crypto.randomUUID(), token = crypto.randomUUID();
    const { client, org, aud, scope, jkt } = binding;
    const [grant] = await this.db.batch<Grant>([
      this.sql(`INSERT INTO grant_state (id,client,org,aud,scope,jkt,sub,installation,idle)
        SELECT ?,client,org,aud,scope,jkt,sub,installation,? FROM device_code
        WHERE id = ? AND exp > ? AND client = ? AND org = ? AND aud = ? AND scope = ? AND jkt = ?
          AND EXISTS (SELECT 1 FROM membership m WHERE m.sub = device_code.sub AND m.org = device_code.org AND enabled = 1)
        RETURNING *`, grantId, now + idleSeconds, id, now, client, org, aud, scope, jkt),
      this.sql('INSERT INTO refresh SELECT ?,id,0 FROM grant_state WHERE id = ?', await digest(token), grantId),
      this.sql('DELETE FROM device_code WHERE id = ? AND EXISTS (SELECT 1 FROM grant_state WHERE id = ?)', id, grantId),
    ]);
    return grant.results[0] ? { grant: grant.results[0], token } : null;
  }

  async lookup(token: string) {
    return await this.sql(`SELECT g.*, r.generation AS presented FROM refresh r
      JOIN grant_state g ON g.id = r.grant_id WHERE r.digest = ?`, await digest(token))
      .first<Grant & { presented: number }>();
  }

  async rotate(token: string, binding: Binding, now: number) {
    const current = await this.lookup(token);
    if (!current || !reviewed.has(current.client) || !matches(current, binding)) return null;
    const next = crypto.randomUUID();
    const writer = crypto.randomUUID();
    const guard = 'id = ? AND revoked = 0 AND idle > ?';
    const [replayed, advanced] = await this.db.batch<Grant>([
      this.sql(`UPDATE grant_state SET revoked = 1 WHERE ${guard} AND generation > ?`,
        current.id, now, current.presented),
      this.sql(`UPDATE grant_state SET generation = generation + 1, writer = ?, idle = ?
        WHERE ${guard} AND generation = ? AND EXISTS
          (SELECT 1 FROM membership m WHERE m.sub = grant_state.sub AND m.org = grant_state.org AND enabled = 1)
        RETURNING *`, writer, now + idleSeconds, current.id, now, current.presented),
      this.sql(`INSERT INTO refresh SELECT ?,id,generation FROM grant_state
        WHERE id = ? AND writer = ? AND revoked = 0`, await digest(next), current.id, writer),
    ]);
    if (replayed.meta.changes) return null;
    return advanced.results[0] ? { grant: advanced.results[0], token: next } : null;
  }

  async revoke(token: string, binding: Binding) {
    const current = await this.lookup(token);
    if (!current || !reviewed.has(current.client) || !matches(current, binding)) return false;
    // Spent digests stay bound to the same stable grant ID. Generation changes cannot redirect logout.
    await this.sql('UPDATE grant_state SET revoked = 1 WHERE id = ?', current.id).run();
    return true;
  }

  async active(id: string, now: number) {
    return await this.sql(`SELECT * FROM grant_state g WHERE id = ? AND revoked = 0 AND idle > ?
      AND EXISTS (SELECT 1 FROM membership m WHERE m.sub = g.sub AND m.org = g.org AND enabled = 1)`, id, now)
      .first<Grant>();
  }

  async cleanup(now: number) {
    const [codes, proofs] = await this.db.batch([
      this.sql('DELETE FROM device_code WHERE exp <= ?', now),
      this.sql('DELETE FROM proof_use WHERE exp <= ?', now),
    ]);
    return { codes: codes.meta.changes, proofs: proofs.meta.changes };
  }
}

function matches(a: Binding, b: Binding) {
  return a.client === b.client && a.aud === b.aud && a.org === b.org && a.scope === b.scope && a.jkt === b.jkt;
}

interface Env {
  VOTER: DurableObjectNamespace;
  DOCTOR_REPLICAS: Record<string, string>;
  DOCTOR_PROXY_TOKEN: string;
  DOCTOR_FLEET_TOKEN: string;
}

type Vote = { active?: string; leases: Map<string, { expires: number; after: number }> };

export const LEASE_MS = 5000;
const EVICTION_MS = 3000;
const HEADERS_MS = 1350;
const MAX_BODY = 24 * 1024;
const HEARTBEAT = '/internal/heartbeat';
const messages = '/v1/doctor/message';
const stream = '/v1/doctor/stream';
const reads = new Set([stream, '/v1/doctor/history']);
const retryable = (status: number) => [500, 502, 503, 504].includes(status)
  || (status >= 520 && status <= 530);
const forwardHeaders = [
  'content-type', 'last-event-id', 'x-doctor-issuer', 'x-doctor-subject',
  'x-doctor-invite', 'x-doctor-name', 'x-doctor-session',
];

const refuse = (status: number) => new Response(null, { status, headers: { 'cache-control': 'no-store' } });
function authenticate(request: Request, secret: string): boolean {
  if (!secret) return false;
  const encoder = new TextEncoder();
  const expected = encoder.encode('Bearer ' + secret);
  const supplied = encoder.encode(request.headers.get('authorization') ?? '');
  return supplied.length === expected.length && crypto.subtle.timingSafeEqual(expected, supplied);
}

function allowed(request: Request, path: string): boolean {
  return (request.method === 'POST' && (path === HEARTBEAT || path === messages))
    || (request.method === 'GET' && reads.has(path));
}

async function readBody(request: Request, limit: number): Promise<Uint8Array | undefined> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const bytes = new Uint8Array(limit);
  let write = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.slice(0, write);
      if (write + value.length > limit) {
        await reader.cancel();
        return undefined;
      }
      bytes.set(value, write);
      write += value.length;
    }
  } finally { reader.releaseLock(); }
}

function fleetOf(replicas: Env['DOCTOR_REPLICAS'] = {}) {
  const fleet = new Map<string, string>();
  for (const [id, value] of Object.entries(replicas)) {
    const url = new URL(value);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || url.protocol !== 'https:' || url.origin !== value) {
      throw new Error('Invalid Doctor replica configuration');
    }
    fleet.set(id, url.origin);
  }
  return fleet;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> | Response {
    const path = new URL(request.url).pathname;
    if (!allowed(request, path)) return refuse(404);
    if (!authenticate(request, path === HEARTBEAT ? env.DOCTOR_FLEET_TOKEN : env.DOCTOR_PROXY_TOKEN)) {
      return refuse(401);
    }
    return env.VOTER.get(env.VOTER.idFromName('cloud-doctor')).fetch(request);
  },
};

export class DoctorVoter {
  private readonly fleet: Map<string, string>;

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    this.fleet = fleetOf(env.DOCTOR_REPLICAS);
  }

  private vote<T>(change: (vote: Vote, now: number) => T): Promise<T> {
    return this.state.storage.transaction(async storage => {
      const vote = await storage.get<Vote>('fleet') ?? { leases: new Map() };
      const now = Date.now();
      for (const [id, lease] of vote.leases) {
        if (!this.fleet.has(id) || (lease.expires <= now && lease.after <= now)) vote.leases.delete(id);
      }
      const result = change(vote, now);
      await storage.put('fleet', vote);
      return result;
    });
  }

  private async heartbeat(request: Request): Promise<Response> {
    const bytes = await readBody(request, 1024);
    if (!bytes) return refuse(413);
    let value: unknown;
    try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return refuse(400); }
    const { id, healthy } = (value ?? {}) as { id?: unknown; healthy?: unknown };
    if (typeof id !== 'string' || !this.fleet.has(id) || typeof healthy !== 'boolean') return refuse(400);
    await this.vote((vote, now) => {
      const after = vote.leases.get(id)?.after ?? 0;
      vote.leases.set(id, { expires: healthy ? now + LEASE_MS : now, after });
      if (!healthy && vote.active === id) delete vote.active;
    });
    return refuse(204);
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    if (!allowed(request, pathname)) return refuse(404);
    if (pathname === HEARTBEAT) return this.heartbeat(request);

    const body = request.method === 'POST' ? await readBody(request, MAX_BODY) : undefined;
    if (request.method === 'POST' && !body) return refuse(413);
    const headers = new Headers({ authorization: 'Bearer ' + this.env.DOCTOR_FLEET_TOKEN });
    for (const name of forwardHeaders) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const tried = new Set<string>();
    while (!request.signal.aborted && tried.size < this.fleet.size) {
      const active = await this.vote((vote, now) => {
        const healthy = (id: string) => {
          const lease = vote.leases.get(id);
          return lease && lease.expires > now && lease.after <= now;
        };
        if (vote.active && !healthy(vote.active)) delete vote.active;
        if (vote.active && !tried.has(vote.active)) return vote.active;
        const id = [...this.fleet.keys()].sort().find(id => !tried.has(id) && healthy(id));
        if (id && !vote.active) vote.active = id;
        return id;
      });
      if (!active) break;
      tried.add(active);

      const upstream = new AbortController();
      const timer = setTimeout(() => upstream.abort(), HEADERS_MS);
      try {
        const response = await fetch(this.fleet.get(active) + pathname + search, {
          method: request.method, headers, body, redirect: 'manual',
          signal: AbortSignal.any([request.signal, upstream.signal]),
        });
        const redirect = response.status >= 300 && response.status < 400;
        const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        // Doctor's JSON 4xx replies describe a request error, such as an unknown turn.
        const clientError = response.status >= 400 && response.status < 500 && type === 'application/json';
        const invalidStream = pathname === stream && !clientError
          && (!response.ok || !response.body || type !== 'text/event-stream');
        if (!redirect && !invalidStream && !retryable(response.status)) return response;
        void response.body?.cancel().catch(() => {});
      } catch {
        // Transport and header deadline failures take the same failover path.
      } finally {
        // A healthy SSE connection may live far longer than the header deadline.
        clearTimeout(timer);
      }

      if (request.signal.aborted) break;
      await this.vote((vote, now) => {
        vote.leases.set(active, { expires: now, after: now + EVICTION_MS });
        if (vote.active === active) delete vote.active;
      });
    }
    return new Response(null, { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '1' } });
  }
}

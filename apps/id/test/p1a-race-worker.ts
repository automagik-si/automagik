import worker from '../src/index';
import type { Env } from '../src/auth';

const RACE_HOLD_HEADER = 'x-test-race-hold';
const RACE_BARRIER_URL = 'https://race-barrier.invalid/hold';
type RaceHoldStage = 'after-consume' | 'before-open' | 'after-open';

function wrapDb(db: D1Database, stage: RaceHoldStage): D1Database {
  let consumed = false;
  let held = false;
  const meta = new WeakMap<object, { stmt: D1PreparedStatement; query: string }>();
  const hold = async () => {
    if (held) return;
    held = true;
    await fetch(`${RACE_BARRIER_URL}?stage=${stage}`);
  };
  const wrapStmt = (stmt: D1PreparedStatement, query: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === 'bind') return (...values: unknown[]) => wrapStmt(target.bind(...values), query);
        if (stage === 'after-consume' && (prop === 'all' || prop === 'first' || prop === 'run' || prop === 'raw')) {
          return async (...args: unknown[]) => {
            if (/delete\s+from\s+["`]?verification["`]?/i.test(query)) {
              const result = await (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args);
              consumed = true;
              return result;
            }
            // Pause on the first DB call after consumeVerificationValue releases its lock,
            // before provider token rows are written and before store.open commits.
            if (consumed && !held && !/verification/i.test(query)) await hold();
            return (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    meta.set(proxy, { stmt, query });
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') return (query: string) => wrapStmt(target.prepare(query), query);
      if (prop === 'batch') {
        return async <T = unknown>(statements: D1PreparedStatement[]) => {
          const isOpen = statements.some(s => /insert\s+into\s+strictOAuthGrant\b/i.test(meta.get(s)?.query ?? ''));
          if (isOpen && stage === 'before-open') await hold();
          const result = await target.batch<T>(statements.map(s => meta.get(s)?.stmt ?? s));
          if (isOpen && stage === 'after-open') await hold();
          return result;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const stage = request.headers.get(RACE_HOLD_HEADER) as RaceHoldStage | null;
    if (!stage) return worker.fetch(request, env, ctx);
    const headers = new Headers(request.headers);
    headers.delete(RACE_HOLD_HEADER);
    return worker.fetch(new Request(request, { headers }), { ...env, DB: wrapDb(env.DB, stage) }, ctx);
  },
} satisfies ExportedHandler<Env>;

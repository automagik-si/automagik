// Public Metrics DB edge API for Alexandria (/api/alexandria/metrics and /api/alexandria/metrics/:feed).
// Backed by dedicated Cloudflare D1 binding ALEXANDRIA_METRICS_DB (strictly isolated from WAITLIST_DB PII)
// with Cloudflare Cache API edge caching (ETag + stale-while-revalidate) and fail-closed authenticated publish.
import { boundedBody, constantEqual, encoder, hash, json } from '../../../../waitlist/lib/shared.js'

export const MAX_METRICS_BODY_BYTES = 524288 // 512 KiB max per feed JSON
export const CACHE_CONTROL_PUBLIC = 'public, max-age=60, stale-while-revalidate=300'

export const ALLOWED_METRICS_FEEDS = Object.freeze([
  'model-cards',
  'alex-bench',
  'engine-quality-ranking',
  'gpu-economics',
  'recipes',
  'open',
  'decision-routers',
  'power-trio-bench',
  'pricing',
])
const ALLOWED_FEED_SET = new Set(ALLOWED_METRICS_FEEDS)

// Fail-closed public privacy & honesty checks run on every published payload before persisting.
const FORBIDDEN_MAX_RE = /\(\s*max\s*\)|\bqwen4\s+max\b|-max\b/i
const FORBIDDEN_EFFORT_RE = /^\s*max\s*$/i
const EXCLUDED_JUDGE_RE = /\b(?:claude|opus)\b/i
const PRIVATE_LEAK_RE = /(?:\/home\/[a-z0-9._-]+|\/Users\/[a-z0-9._-]+|\b(?:[a-z0-9-]+\.(?:internal|local|lan|home\.arpa)|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|sk-proj-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)\b)/i

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const text = v => typeof v === 'string' && v.trim().length > 0
const nonnegative = v => Number.isFinite(v) && v >= 0
const positive = v => Number.isFinite(v) && v > 0

export function hasPrivateLeak(canonicalJson) {
  if (typeof canonicalJson !== 'string' || !canonicalJson) return true
  return PRIVATE_LEAK_RE.test(canonicalJson)
}

function hasForbiddenMaxEntry(obj) {
  if (!record(obj)) return false
  for (const key of ['id', 'model', 'model_id', 'base_model', 'repo']) {
    if (typeof obj[key] === 'string' && FORBIDDEN_MAX_RE.test(obj[key])) return true
  }
  if (typeof obj.effort === 'string' && FORBIDDEN_EFFORT_RE.test(obj.effort)) return true
  return false
}

// Fail-closed structural schema checks mirroring apps/landing/alexandria/catalogs.js without cross-bundle ?v= imports.
export function validateMetricsFeed(feedName, data) {
  if (!ALLOWED_FEED_SET.has(feedName) || !record(data)) return false
  switch (feedName) {
    case 'model-cards':
      return data.schema_version === '1.0'
        && text(data.updated_at)
        && text(data.price_version)
        && Array.isArray(data.cards) && data.cards.length > 0
        && data.total_public_models === data.cards.length
        && data.cards.every(c => record(c) && text(c.model_id) && record(c.current_open_choice) && record(c.economics)
          && !hasForbiddenMaxEntry(c) && !hasForbiddenMaxEntry(c.current_open_choice))
    case 'alex-bench': {
      if (data.schema_version !== '2.0' || !text(data.updated_at_utc) || !record(data.pillars)
        || !Array.isArray(data.models) || !data.models.length) return false
      if (record(data.clean_baseline_policy) && EXCLUDED_JUDGE_RE.test(String(data.clean_baseline_policy.canonical_judge ?? ''))) {
        return false
      }
      if (data.frontier_landscape != null) {
        const fl = data.frontier_landscape
        if (!record(fl) || fl.forbid_max_effort !== true || !Array.isArray(fl.models) || !fl.models.length) return false
        if (fl.models.some(hasForbiddenMaxEntry)) return false
      }
      for (const m of data.models) {
        const peers = m?.pillars?.artificial_analysis?.reference_peers
        if (Array.isArray(peers) && peers.some(hasForbiddenMaxEntry)) return false
        const rm = m?.pillars?.realism_mark
        if (rm && EXCLUDED_JUDGE_RE.test(String(rm.judge_model ?? ''))) return false
      }
      return true
    }
    case 'engine-quality-ranking':
      return data.schema_version === '2.0'
        && record(data.clean_baseline_policy)
        && !EXCLUDED_JUDGE_RE.test(String(data.clean_baseline_policy.canonical_judge ?? ''))
        && Array.isArray(data.ranked_full_runs)
        && Array.isArray(data.in_progress_partial_runs)
        && [...data.ranked_full_runs, ...data.in_progress_partial_runs]
          .every(r => record(r) && !EXCLUDED_JUDGE_RE.test(String(r.judge_model ?? '')))
    case 'gpu-economics':
      return data.schema_version === '1.1'
        && text(data.model) && text(data.updated_at)
        && record(data.defaults) && record(data.gpus)
        && Array.isArray(data.entries) && data.entries.length > 0
    case 'recipes':
      return data.schema_version === '1.0'
        && Array.isArray(data.recipes) && data.recipes.length > 0
        && data.recipes.every(r => record(r) && text(r.id) && text(r.agent_prompt))
    case 'open':
      return data.schema_version === '1.0'
        && data.initiative === 'Alexandria'
        && record(data.fair_economics)
        && record(data.sustainability_ledger)
        && Array.isArray(data.models) && data.models.length > 0
        && data.models.every(m => record(m) && text(m.model_id) && !hasForbiddenMaxEntry(m))
    case 'decision-routers':
      return data.schema_version === '1.0'
        && text(data.updated_at) && text(data.benchmark)
        && record(data.winners)
        && Array.isArray(data.models) && data.models.length > 0
        && data.models.every(m => record(m) && text(m.repo) && text(m.license)
          && !hasForbiddenMaxEntry(m)
          && nonnegative(m.lat_p50_ms) && nonnegative(m.overall_acc_std_pct) && m.overall_acc_std_pct <= 100)
    case 'power-trio-bench':
      return data.schema_version === '1.0'
        && text(data.updated_at) && text(data.title)
        && Array.isArray(data.controlled_5domain_shootout) && data.controlled_5domain_shootout.length > 0
        && record(data.live_production_e2e_rtx_pro_6000_96gb)
        && record(data.live_production_e2e_rtx_pro_6000_96gb.live_e2e_scores)
    case 'pricing':
      return text(data.schema_version)
        && text(data.price_version)
        && Array.isArray(data.models) && data.models.length > 0
        && data.models.every(m => record(m) && text(m.model_id) && !hasForbiddenMaxEntry(m)
          && nonnegative(m.input_usd_per_1m) && nonnegative(m.output_usd_per_1m)
          && (m.wh_per_1m_out == null || positive(m.wh_per_1m_out) || m.wh_per_1m_out === 0))
    default:
      return false
  }
}

function extractUpdatedAt(data, fallbackUtc) {
  for (const key of ['updated_at_utc', 'updated_at', 'generated_at_utc', 'measured_at_utc']) {
    if (text(data?.[key])) return String(data[key]).trim()
  }
  return fallbackUtc
}

function parseFeedParam(params, requestUrl) {
  const raw = params?.feed
  if (Array.isArray(raw)) {
    if (raw.length === 0) return ''
    if (raw.length > 1) return null
    return String(raw[0]).trim()
  }
  if (typeof raw === 'string') return raw.trim()
  try {
    const pathname = new URL(requestUrl).pathname.replace(/\/+$/, '')
    const prefix = '/api/alexandria/metrics'
    if (pathname === prefix) return ''
    if (pathname.startsWith(`${prefix}/`)) {
      const rest = pathname.slice(prefix.length + 1)
      return rest.includes('/') ? null : rest.trim()
    }
  } catch {
    return null
  }
  return ''
}

function apiHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Access-Control-Allow-Origin': '*',
    ...extra,
  }
}

function withNoStore(data, status = 200, extra = {}) {
  const res = json(data, status)
  res.headers.set('X-Content-Type-Options', 'nosniff')
  for (const [k, v] of Object.entries(extra)) res.headers.set(k, v)
  return res
}

function normalizeEtag(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
}

function etagMatches(ifNoneMatchHeader, etag) {
  if (typeof ifNoneMatchHeader !== 'string' || !ifNoneMatchHeader.trim() || !etag) return false
  const target = normalizeEtag(etag)
  if (!target) return false
  return ifNoneMatchHeader.split(',').some(part => {
    const trimmed = part.trim()
    return trimmed === '*' || normalizeEtag(trimmed) === target
  })
}

function canonicalCacheRequest(requestUrl, feed) {
  try {
    const origin = new URL(requestUrl).origin
    return new Request(feed ? `${origin}/api/alexandria/metrics/${feed}` : `${origin}/api/alexandria/metrics`, {
      method: 'GET',
    })
  } catch {
    return null
  }
}

async function authorizePublish(request, env) {
  const expected = typeof env?.ALEXANDRIA_METRICS_PUBLISH_TOKEN === 'string'
    ? env.ALEXANDRIA_METRICS_PUBLISH_TOKEN.trim()
    : ''
  if (!expected) return { ok: false, status: 503, error: 'metrics_publish_unconfigured' }
  const auth = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  if (!match) return { ok: false, status: 401, error: 'unauthorized' }
  const [gotDigest, expDigest] = await Promise.all([
    hash(match[1].trim()),
    hash(expected),
  ])
  if (!constantEqual(gotDigest, expDigest)) return { ok: false, status: 401, error: 'unauthorized' }
  return { ok: true }
}

function edgeCache() {
  return typeof globalThis.caches?.default?.match === 'function' ? globalThis.caches.default : null
}

async function purgeEdgeCache(origin, feedName) {
  const cache = edgeCache()
  if (!cache) return
  try {
    await Promise.all([
      cache.delete(new Request(`${origin}/api/alexandria/metrics`, { method: 'GET' })),
      cache.delete(new Request(`${origin}/api/alexandria/metrics/${feedName}`, { method: 'GET' })),
    ])
  } catch {
    // Non-fatal: cache expires naturally within 60s.
  }
}

export async function onRequest({
  request,
  env = {},
  params = {},
  nowFn = () => new Date().toISOString(),
}) {
  const method = request.method.toUpperCase()
  const feed = parseFeedParam(params, request.url)
  if (feed === null) return withNoStore({ error: 'invalid_feed' }, 400)

  // ---- GET /api/alexandria/metrics (manifest) or GET /api/alexandria/metrics/:feed ----
  if (method === 'GET' || method === 'HEAD') {
    if (feed && !ALLOWED_FEED_SET.has(feed)) {
      return withNoStore({ error: 'unknown_feed', allowed: ALLOWED_METRICS_FEEDS }, 404)
    }

    const db = env?.ALEXANDRIA_METRICS_DB
    if (!db) {
      if (!feed) {
        return new Response(method === 'HEAD' ? null : JSON.stringify({ source: 'unconfigured', feeds: {} }), {
          status: 200,
          headers: apiHeaders({ 'Cache-Control': 'public, max-age=30' }),
        })
      }
      return withNoStore({ error: 'metrics_db_unconfigured' }, 503)
    }

    const cache = edgeCache()
    const cacheKey = cache ? canonicalCacheRequest(request.url, feed) : null
    const ifNoneMatchHeader = request.headers.get('if-none-match') ?? ''
    if (cache && cacheKey) {
      try {
        const cached = await cache.match(cacheKey)
        if (cached) {
          if (etagMatches(ifNoneMatchHeader, cached.headers.get('etag'))) {
            return new Response(null, { status: 304, headers: cached.headers })
          }
          return method === 'HEAD'
            ? new Response(null, { status: cached.status, headers: cached.headers })
            : cached
        }
      } catch {
        // Fall through to database read.
      }
    }

    try {
      if (!feed) {
        const rows = await db
          .prepare('SELECT feed_name, sha256, schema_version, updated_at_utc, published_at_utc, source_repo, source_commit FROM metrics_feeds ORDER BY feed_name ASC')
          .all()
        const feeds = {}
        for (const row of (rows?.results ?? [])) {
          if (!ALLOWED_FEED_SET.has(row.feed_name)) continue
          feeds[row.feed_name] = {
            sha256: row.sha256,
            schema_version: row.schema_version,
            updated_at_utc: row.updated_at_utc,
            published_at_utc: row.published_at_utc,
            ...(row.source_repo ? { source_repo: row.source_repo } : {}),
            ...(row.source_commit ? { source_commit: row.source_commit } : {}),
          }
        }
        const body = JSON.stringify({ source: 'd1', feeds })
        const etag = await hash(body)
        if (etagMatches(ifNoneMatchHeader, etag)) {
          return new Response(null, {
            status: 304,
            headers: apiHeaders({
              ETag: `"${etag}"`,
              'Cache-Control': CACHE_CONTROL_PUBLIC,
              'X-Alexandria-Metrics-Source': 'd1',
            }),
          })
        }
        const res = new Response(method === 'HEAD' ? null : body, {
          status: 200,
          headers: apiHeaders({
            ETag: `"${etag}"`,
            'Cache-Control': CACHE_CONTROL_PUBLIC,
            'X-Alexandria-Metrics-Source': 'd1',
          }),
        })
        if (cache && cacheKey && method === 'GET') await cache.put(cacheKey, res.clone()).catch(() => {})
        return res
      }

      const row = await db
        .prepare('SELECT payload_json, sha256, schema_version, updated_at_utc, published_at_utc FROM metrics_feeds WHERE feed_name = ?')
        .bind(feed)
        .first()
      if (!row || !text(row.payload_json)) {
        return withNoStore({ error: 'feed_not_published', feed }, 404)
      }
      const etag = String(row.sha256 ?? '')
      if (etagMatches(ifNoneMatchHeader, etag)) {
        return new Response(null, {
          status: 304,
          headers: apiHeaders({
            ETag: `"${etag}"`,
            'Cache-Control': CACHE_CONTROL_PUBLIC,
            'X-Alexandria-Metrics-Source': 'd1',
            'X-Alexandria-Metrics-Sha256': etag,
          }),
        })
      }
      const res = new Response(method === 'HEAD' ? null : row.payload_json, {
        status: 200,
        headers: apiHeaders({
          ETag: `"${etag}"`,
          'Cache-Control': CACHE_CONTROL_PUBLIC,
          'X-Alexandria-Metrics-Source': 'd1',
          'X-Alexandria-Metrics-Sha256': etag,
          'X-Alexandria-Metrics-Updated': String(row.updated_at_utc ?? ''),
          'X-Alexandria-Metrics-Published': String(row.published_at_utc ?? ''),
        }),
      })
      if (cache && cacheKey && method === 'GET') await cache.put(cacheKey, res.clone()).catch(() => {})
      return res
    } catch {
      return withNoStore({ error: 'metrics_db_error' }, 503)
    }
  }

  // ---- POST /api/alexandria/metrics/publish (envelope) or POST /api/alexandria/metrics/:feed (raw) ----
  if (method === 'POST') {
    const isEnvelopeRoute = feed === 'publish'
    if (!isEnvelopeRoute && (!feed || !ALLOWED_FEED_SET.has(feed))) {
      return withNoStore({ error: 'unknown_feed', allowed: ALLOWED_METRICS_FEEDS }, 400)
    }
    const auth = await authorizePublish(request, env)
    if (!auth.ok) return withNoStore({ error: auth.error }, auth.status)
    const db = env?.ALEXANDRIA_METRICS_DB
    if (!db) return withNoStore({ error: 'metrics_db_unconfigured' }, 503)

    const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      return withNoStore({ error: 'unsupported_media_type' }, 415)
    }

    let rawBody
    try {
      rawBody = await boundedBody(request, MAX_METRICS_BODY_BYTES)
    } catch (error) {
      if (error?.message === 'BODY_LIMIT') return withNoStore({ error: 'payload_too_large' }, 413)
      return withNoStore({ error: 'invalid_json' }, 400)
    }
    if (encoder.encode(rawBody).length > MAX_METRICS_BODY_BYTES) {
      return withNoStore({ error: 'payload_too_large' }, 413)
    }

    let parsedBody
    try {
      parsedBody = JSON.parse(rawBody)
    } catch {
      return withNoStore({ error: 'invalid_json' }, 400)
    }

    let targetFeed = feed
    let payload = parsedBody
    let declaredSha = null
    let declaredUpdatedAt = null
    let sourceRepo = String(request.headers.get('x-source-repo') ?? '').trim().slice(0, 120)
    let sourceCommit = String(request.headers.get('x-source-commit') ?? '').trim().slice(0, 64)
    let publishedBy = String(request.headers.get('x-published-by') ?? '').trim().slice(0, 80)

    if (isEnvelopeRoute) {
      if (!record(parsedBody) || !text(parsedBody.feed_name) || !record(parsedBody.payload)) {
        return withNoStore({ error: 'invalid_publish_envelope' }, 400)
      }
      targetFeed = parsedBody.feed_name.trim()
      if (!ALLOWED_FEED_SET.has(targetFeed)) {
        return withNoStore({ error: 'unknown_feed', allowed: ALLOWED_METRICS_FEEDS }, 400)
      }
      payload = parsedBody.payload
      if (parsedBody.sha256 != null) {
        if (typeof parsedBody.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(parsedBody.sha256.trim())) {
          return withNoStore({ error: 'invalid_sha256' }, 422)
        }
        declaredSha = parsedBody.sha256.trim().toLowerCase()
      }
      if (text(parsedBody.updated_at_utc)) declaredUpdatedAt = parsedBody.updated_at_utc.trim().slice(0, 64)
      if (text(parsedBody.source_repo)) sourceRepo = parsedBody.source_repo.trim().slice(0, 120)
      if (text(parsedBody.source_commit)) sourceCommit = parsedBody.source_commit.trim().slice(0, 64)
      if (text(parsedBody.published_by)) publishedBy = parsedBody.published_by.trim().slice(0, 80)
    }

    const canonicalJson = JSON.stringify(payload)
    if (hasPrivateLeak(canonicalJson) || hasPrivateLeak(`${sourceRepo} ${sourceCommit} ${publishedBy}`)) {
      return withNoStore({ error: 'privacy_policy_violation' }, 422)
    }
    if (!validateMetricsFeed(targetFeed, payload)) {
      return withNoStore({ error: 'invalid_feed_schema', feed: targetFeed }, 422)
    }

    const sha256 = await hash(canonicalJson)
    if (declaredSha && declaredSha !== sha256) {
      return withNoStore({ error: 'sha256_mismatch', expected: sha256 }, 422)
    }
    const publishedAt = nowFn()
    const updatedAt = declaredUpdatedAt ?? extractUpdatedAt(payload, publishedAt)
    const schemaVersion = String(payload.schema_version ?? '1.0')

    try {
      const upsertStmt = db.prepare(
        `INSERT INTO metrics_feeds
           (feed_name, payload_json, sha256, schema_version, updated_at_utc, published_at_utc, source_repo, source_commit, published_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(feed_name) DO UPDATE SET
           payload_json = excluded.payload_json,
           sha256 = excluded.sha256,
           schema_version = excluded.schema_version,
           updated_at_utc = excluded.updated_at_utc,
           published_at_utc = excluded.published_at_utc,
           source_repo = excluded.source_repo,
           source_commit = excluded.source_commit,
           published_by = excluded.published_by`,
      ).bind(targetFeed, canonicalJson, sha256, schemaVersion, updatedAt, publishedAt, sourceRepo, sourceCommit, publishedBy)

      const historyStmt = db.prepare(
        `INSERT INTO metrics_feed_history
           (feed_name, payload_json, sha256, schema_version, updated_at_utc, published_at_utc, source_repo, source_commit, published_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(targetFeed, canonicalJson, sha256, schemaVersion, updatedAt, publishedAt, sourceRepo, sourceCommit, publishedBy)

      if (typeof db.batch === 'function') {
        await db.batch([upsertStmt, historyStmt])
      } else {
        await upsertStmt.run()
        await historyStmt.run()
      }
    } catch {
      return withNoStore({ error: 'metrics_db_write_failed' }, 503)
    }

    try {
      await purgeEdgeCache(new URL(request.url).origin, targetFeed)
    } catch {
      // Ignore malformed request URL in tests.
    }

    return withNoStore({
      ok: true,
      feed: targetFeed,
      sha256,
      schema_version: schemaVersion,
      updated_at_utc: updatedAt,
      published_at_utc: publishedAt,
      source_repo: sourceRepo,
      source_commit: sourceCommit,
    }, 200)
  }

  return withNoStore({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD, POST' })
}

#!/usr/bin/env node
// Publishes canonical bundled Alexandria feeds to the live Public Metrics DB endpoint
// (POST /api/alexandria/metrics/publish) so the live site updates with zero redeploy.
// Usage:
//   ALEXANDRIA_METRICS_PUBLISH_TOKEN=... node apps/landing/scripts/publish-metrics.mjs \
//     [--base https://automagik.si] [--feed open] [--source-repo automagik-si/automagik] [--source-commit <sha>]
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const FEEDS = [
  ['model-cards', '../alexandria/data/model-cards.json'],
  ['alex-bench', '../alexandria/data/alex-bench.json'],
  ['engine-quality-ranking', '../alexandria/data/engine-quality-ranking.json'],
  ['gpu-economics', '../alexandria/data/gpu-economics.json'],
  ['recipes', '../alexandria/data/recipes.json'],
  ['open', '../alexandria/open.json'],
  ['decision-routers', '../alexandria/data/decision-routers.json'],
  ['power-trio-bench', '../alexandria/data/power-trio-bench.json'],
]

const args = process.argv.slice(2)
const argVal = (flag, fallback) => {
  const idx = args.indexOf(flag)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
}
const base = argVal('--base', 'https://automagik.si').replace(/\/+$/, '')
const onlyFeed = argVal('--feed', '')
const sourceRepo = argVal('--source-repo', 'automagik-si/automagik')
const sourceCommit = argVal('--source-commit', '')
const publishedBy = argVal('--published-by', 'publish-metrics-cli')
const token = (process.env.ALEXANDRIA_METRICS_PUBLISH_TOKEN ?? '').trim()
if (!token) {
  console.error('Missing ALEXANDRIA_METRICS_PUBLISH_TOKEN environment variable.')
  process.exit(1)
}

const selected = onlyFeed ? FEEDS.filter(([name]) => name === onlyFeed) : FEEDS
if (!selected.length) {
  console.error(`Unknown --feed: ${onlyFeed}`)
  process.exit(1)
}

for (const [feedName, relPath] of selected) {
  const absPath = fileURLToPath(new URL(relPath, import.meta.url))
  const payload = JSON.parse(readFileSync(absPath, 'utf8'))
  const canonical = JSON.stringify(payload)
  const sha256 = createHash('sha256').update(canonical).digest('hex')
  const envelope = {
    feed_name: feedName,
    payload,
    sha256,
    source_repo: sourceRepo,
    source_commit: sourceCommit,
    published_by: publishedBy,
  }
  const res = await fetch(`${base}/api/alexandria/metrics/publish`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(envelope),
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  })
  const text = await res.text()
  if (!res.ok) {
    console.error(`FAILED ${feedName}: HTTP ${res.status} ${text}`)
    process.exit(1)
  }
  const out = JSON.parse(text)
  console.log(`PUBLISHED ${feedName}: sha256=${out.sha256.slice(0, 12)} updated=${out.updated_at_utc}`)
}

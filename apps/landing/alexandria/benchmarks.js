import {
  alexBenchPillarSummary, isVerifiedPillarStatus, loadAlexBench, loadEngineRanking, loadModelCatalog, scoreComponents,
} from './catalogs.js'
import { badge, byId, cell, definition, metricList, node, number } from './dom.js'
import { renderKnowledgeAreas } from './knowledge-areas.js'
import { mountRefresh } from './refresh.js'

function rowHeading(value, detail) {
  const heading = node('th', '', value)
  heading.scope = 'row'
  if (detail) heading.append(node('small', '', detail))
  return heading
}

function rankingRow(run) {
  const row = node('tr')
  const breakdown = node('dl', 'score-breakdown')
  for (const [key, label] of scoreComponents) {
    breakdown.append(node('dt', '', label), node('dd', 'number', number(run.score_breakdown[key], 0)))
  }
  const breakdownCell = cell()
  breakdownCell.append(breakdown)
  row.append(
    rowHeading(`#${run.rank} ${run.model}`, `${run.scenes_passed}/${run.scenes_total} scenes passed`),
    cell(run.engine, run.engine_version),
    cell(run.gpu),
    cell(run.weights_quant, `${run.kv_quant} KV`),
    cell(number(run.score, 1, 1), '', true),
    breakdownCell,
    cell(number(run.peak_decode_tps), '', true),
    cell(number(run.wh_per_1m_out, 2), '', true),
    cell(number(run.score_per_wh_1m, 2), '', true),
  )
  return row
}

function hardwareRow(card) {
  const receipt = card.live_receipt
  const row = node('tr')
  const verdict = cell()
  const passed = receipt.verdict === 'PASS'
  const label = receipt.verdict === 'REJECT' ? 'REJECT — tuning' : receipt.verdict
  verdict.append(badge(label, passed ? 'live' : 'proposal'))
  row.append(rowHeading(card.model_id), verdict,
    cell(`${receipt.prompts_passed}/${receipt.prompts_total}`, '', true),
    cell(`${number(receipt.median_decode_tps, 2)} tok/s`, '', true),
    cell(`${number(receipt.p95_ttft_ms, 2)} ms`, '', true),
  )
  return row
}

const PILLAR_SHORT_NAMES = {
  realism_mark: 'Realism Mark',
  unfold_bench: 'Unfold Bench',
  artificial_analysis: 'AA',
}

const PILLAR_STATUS_BADGES = {
  realism_mark: {
    live_verified: ['Live verified', 'live'],
  },
  unfold_bench: {
    live_verified: ['Live verified', 'live'],
    live_upstream_awaiting_alex_submission: ['Awaiting Alexandria model submission', 'proposal'],
    pending_alex_submission: ['Awaiting Alexandria model submission', 'proposal'],
  },
  artificial_analysis: {
    live_verified: ['Live verified', 'live'],
    pending_verified_snapshot: ['External Reference (As-Is) — Pending verified snapshot', 'proposal'],
  },
}

function formatList(items) {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} & ${items.at(-1)}`
}

function updatePillarStatus(elementId, pillarKey, status) {
  const el = byId(elementId)
  if (!el) return
  const [label, tone] = PILLAR_STATUS_BADGES[pillarKey]?.[status]
    ?? [status.replaceAll('_', ' '), isVerifiedPillarStatus(status) ? 'live' : 'proposal']
  el.textContent = label
  el.className = `badge ${tone}`
}

function renderPolicyAndPillars(alexBench) {
  const { composite_policy: policy, reference_benchmark_policy: refPolicy, pillars, models } = alexBench
  const lead = models[0]
  const realism = pillars.realism_mark
  const unfold = pillars.unfold_bench
  const summary = unfold.upstream_summary
  const aa = pillars.artificial_analysis
  const pillarSummary = alexBenchPillarSummary(lead)

  updatePillarStatus('realism-pillar-status', 'realism_mark', realism.status)
  updatePillarStatus('unfold-pillar-status', 'unfold_bench', unfold.status)
  updatePillarStatus('aa-pillar-status', 'artificial_analysis', aa.status)

  const policyEl = byId('alex-bench-policy')
  if (policyEl) {
    const compositeText = !pillarSummary.complete || lead.alex_bench_sum_300 === null
      ? `null (${pillarSummary.label} pillars verified)`
      : `${number(lead.alex_bench_sum_300, 1, 1)} / 300 (${number(lead.alex_bench_mean_100, 1, 1)} mean)`
    const verifiedNames = pillarSummary.verifiedIds.map(id => PILLAR_SHORT_NAMES[id])
    const pendingNames = pillarSummary.pendingIds.map(id => PILLAR_SHORT_NAMES[id])
    const statusNote = pillarSummary.complete
      ? 'All 3 pillars verified live'
      : verifiedNames.length
        ? `${formatList(verifiedNames)} live, ${formatList(pendingNames)} awaiting verified receipts`
        : 'All 3 pillars awaiting verified receipts'
    policyEl.replaceChildren(
      definition('Composite scoring', 'Equal-weight sum 0–300 / mean 0–100', policy.strict_completeness_rule),
      definition(`${lead.model} composite`, compositeText,
        `Covers ${lead.alex_roles.length} Alex roles · ${statusNote}`),
      definition('Reference benchmark GPU', refPolicy.reference_gpu_name,
        `Default ${refPolicy.reference_gpu} · Production fleet stays heterogeneous for turnaround and Wh/1M`),
    )
  }

  const refCallout = byId('reference-5090-callout')
  const refStack = lead.pillars.realism_mark?.reference_5090_stack
  if (refCallout) {
    const head = node('div', 'reference-callout-head')
    const titleWrap = node('div')
    titleWrap.append(
      node('p', 'eyebrow', 'Reference Benchmark Policy & Stack'),
      node('h3', '', `${refPolicy.reference_gpu_name} (${refPolicy.reference_gpu})`),
    )
    const tags = node('div', 'badges')
    tags.append(badge(`Default: ${refPolicy.reference_gpu}`, 'ka-role-badge'))
    if (refPolicy.heterogeneous_production_fleet) {
      tags.append(badge('Heterogeneous production fleet', 'live'))
    }
    head.append(titleWrap, tags)

    const rationale = node('p', 'reference-callout-rationale', refPolicy.rationale)
    const parts = [head, rationale]
    if (refStack) {
      parts.push(metricList('reference-stack-metrics', [
        ['Reference engine & quant', `${refStack.engine} · ${refStack.weights_quant}`, `${refStack.kv_quant} KV · ${refStack.gpu}`],
        ['Realism Mark v2.0', `${number(refStack.composite_score, 1, 1)} / 10,000`,
          `${refStack.scenes_passed}/${refStack.scenes_total} scenes passed · ${number(refStack.opus_rubric_0_100, 1, 1)} Opus rubric`],
        ['Reference recipe', refStack.recipe_id, 'Standard single-GPU baseline receipt'],
      ]))
    }
    refCallout.replaceChildren(...parts)
  }

  const realismMeta = byId('realism-pillar-meta')
  if (realismMeta) {
    const refStack = lead.pillars.realism_mark?.reference_5090_stack
    const items = [
      ['Complete 5/5 runs', `${realism.full_5_of_5_runs} ranked`],
      ['In-progress arms', `${realism.in_progress_arms} partial`],
    ]
    if (refStack) {
      items.push(['RTX 5090 reference', `${number(refStack.composite_score, 1, 1)} (${refStack.scenes_passed}/${refStack.scenes_total})`])
    }
    realismMeta.replaceChildren(metricList('pillar-metrics', items))
  }

  const unfoldMeta = byId('unfold-pillar-meta')
  if (unfoldMeta) {
    const builtDate = typeof summary.built_utc === 'string' && summary.built_utc.length >= 10
      ? summary.built_utc.slice(0, 10)
      : null
    const metrics = metricList('pillar-metrics', [
      ['Version & license', `${summary.bench_version} (${unfold.license})`,
        builtDate ? `Upstream snapshot ${builtDate} (UTC)` : undefined],
      ['Skills & progress', `${summary.skills_total} skills · ${number(summary.progress_index_pct, 1, 1)}%`],
      ['Memory-decide runs', `${summary.memory_decide_runs_total} scored`],
      ['Voice expression', `${summary.voice_expression_cases} EN+PT-BR cases`],
    ])
    const uniqueLocal = []
    const seen = new Set()
    for (const run of summary.memory_decide_passing_local) {
      const key = `${run.model}|${run.quant}|${run.decisions_ok}/${run.of}`
      if (seen.has(key)) continue
      seen.add(key)
      uniqueLocal.push(run)
      if (uniqueLocal.length >= 3) break
    }
    const localList = node('ul', 'upstream-list')
    for (const run of uniqueLocal) {
      localList.append(node('li', '',
        `${run.model} (${run.quant}, ${run.license}): ${run.decisions_ok}/${run.of} · p95 ${number(run.p95_ms, 1, 1)} ms`))
    }
    const voiceNote = node('p', 'pillar-footnote',
      `Voice expression leaders: ${summary.voice_expression_top_local.model} (${number(summary.voice_expression_top_local.expression_score, 1, 1)} local) vs. ${summary.voice_expression_top_cloud.model} (${number(summary.voice_expression_top_cloud.expression_score, 1, 1)} cloud). Alexandria submissions: ${summary.alex_submissions.length}.`)
    unfoldMeta.replaceChildren(
      metrics,
      node('p', 'pillar-subhead', 'Top local memory-decide models (upstream):'),
      localList,
      voiceNote,
    )
  }

  const aaMeta = byId('aa-pillar-meta')
  if (aaMeta) {
    const leadAA = lead.pillars.artificial_analysis
    const aaStatusText = isVerifiedPillarStatus(aa.status)
      ? 'Live verified'
      : aa.status === 'pending_verified_snapshot'
        ? 'Pending verified snapshot'
        : aa.status.replaceAll('_', ' ')
    const aaSubmissionsText = leadAA?.intelligence_index_0_100 != null
      ? `${number(leadAA.intelligence_index_0_100, 1, 1)} / 100${leadAA.snapshot_date ? ` (${leadAA.snapshot_date})` : ''}`
      : 'Awaiting verified ingestion'
    aaMeta.replaceChildren(
      metricList('pillar-metrics', [
        ['Status', aaStatusText],
        ['Alexandria submissions', aaSubmissionsText],
      ]),
      node('p', 'pillar-footnote', aa.note),
    )
  }
}

async function loadBenchmarks(fresh) {
  const [alexBench, ranking, models] = await Promise.all([
    loadAlexBench(fresh),
    loadEngineRanking(fresh),
    loadModelCatalog(fresh),
  ])
  return { alexBench, ranking, models }
}

function renderBenchmarks({ alexBench, ranking, models }) {
  renderPolicyAndPillars(alexBench)
  const full = ranking.ranked_full_runs
  const receipts = models.cards.filter(card => card.live_receipt)
  byId('ranking-rows').replaceChildren(...full.map(rankingRow))
  byId('speed-rows').replaceChildren(...receipts.map(hardwareRow))
  const partial = ranking.partial_runs_count
  byId('ranking-summary').textContent =
    `${full.length} ranked runs completed all 5 scenes. ${partial} partial ${partial === 1 ? 'run is' : 'runs are'} excluded from the ranking.`
}

export function mountBenchmarks() {
  renderKnowledgeAreas(byId('knowledge-areas-bench'), { interactive: true })
  return mountRefresh(loadBenchmarks, renderBenchmarks, ({ alexBench, ranking }) =>
    `Alex-Bench dated ${alexBench.updated_at_utc.slice(0, 10)} · Realism Mark dated ${ranking.updated_at_utc.slice(0, 10)} (UTC).`)
}

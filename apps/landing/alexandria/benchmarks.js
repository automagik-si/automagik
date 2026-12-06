import { loadEngineRanking, loadModelCatalog, scoreComponents } from './catalogs.js'
import { byId, badge, cell, node, number } from './dom.js'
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

async function loadBenchmarks(fresh) {
  const [ranking, models] = await Promise.all([loadEngineRanking(fresh), loadModelCatalog(fresh)])
  return { ranking, models }
}

function renderBenchmarks({ ranking, models }) {
  const full = ranking.ranked_full_runs
  const receipts = models.cards.filter(card => card.live_receipt)
  byId('ranking-rows').replaceChildren(...full.map(rankingRow))
  byId('speed-rows').replaceChildren(...receipts.map(hardwareRow))
  const partial = ranking.partial_runs_count
  byId('ranking-summary').textContent =
    `${full.length} ranked runs completed all 5 scenes. ${partial} partial ${partial === 1 ? 'run is' : 'runs are'} excluded from the ranking.`
}

export function mountBenchmarks() {
  return mountRefresh(loadBenchmarks, renderBenchmarks, ({ ranking }) =>
    `Realism Mark ranking dated ${ranking.updated_at_utc.slice(0, 10)} (UTC).`)
}

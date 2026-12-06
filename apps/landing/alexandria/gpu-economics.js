// Alexandria's GPU Rent-vs-Buy & Payback Economics Engine v1.1, ported from
// web/calculator/lib/gpuEconomics.ts. Both options use the same workload and duty cycle.
export const DEFAULT_ECONOMICS = {
  reference_gpu: "rtx-5090-32gb",
  kwh_rate_usd: 0.15,
  power_overhead: 1.1,
  horizon_months: 24,
  residual_pct: 0.3,
  rent_idle_factor: 1.3,
  rent_storage_usd_month: 5,
  local_cache_miss_rate: 0.05,
  min_stream_tps: 30
};

// GPU-only measurements exclude the host's CPU, RAM, and board.
export const HOST_IDLE_WATTS_WHEN_GPU_ONLY = 65;
export const HOST_LOAD_WATTS_WHEN_GPU_ONLY = 85;
export const MIN_MONTHLY_SAVINGS_USD = 15;

export const WORKLOAD_PRESETS = {
  solo: {
    label: "Solo Dev ($120/mo)",
    desc: "1 coding agent, ~100h/mo active",
    input: {
      period_days: 30,
      spend_usd: 120,
      spend_basis: "billed",
      tokens: {
        input_uncached: 9_000_000,
        cache_read: 160_000_000,
        cache_write: 10_000_000,
        output_total: 4_500_000,
        output_reasoning: 1_500_000
      },
      workload: {
        active_hours: 100,
        p95_concurrency: 1,
        p95_context_tokens: 48_000,
        max_context_tokens: 96_000,
        needs_vision: false
      }
    }
  },
  power: {
    label: "Heavy Agent User ($300/mo)",
    desc: "2–4 parallel agents, ~160h/mo active",
    input: {
      period_days: 30,
      spend_usd: 300,
      spend_basis: "billed",
      tokens: {
        input_uncached: 22_000_000,
        cache_read: 420_000_000,
        cache_write: 26_000_000,
        output_total: 11_500_000,
        output_reasoning: 3_800_000
      },
      workload: {
        active_hours: 160,
        p95_concurrency: 4,
        p95_context_tokens: 64_000,
        max_context_tokens: 110_000,
        needs_vision: false
      }
    }
  },
  team: {
    label: "Small Team / Swarm ($1,400/mo)",
    desc: "8–16 parallel agents, ~320h/mo active",
    input: {
      period_days: 30,
      spend_usd: 1400,
      spend_basis: "billed",
      tokens: {
        input_uncached: 110_000_000,
        cache_read: 2_100_000_000,
        cache_write: 125_000_000,
        output_total: 52_000_000,
        output_reasoning: 16_000_000
      },
      workload: {
        active_hours: 320,
        p95_concurrency: 12,
        p95_context_tokens: 64_000,
        max_context_tokens: 120_000,
        needs_vision: false
      }
    }
  }
};

function num(v, fallback = 0) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function optNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

// Worthit v1.1 exports a monthly subscription and a list-equivalent window subtotal.
// Older exports used spend_usd and p95_concurrency.
export function parseWorthitExport(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return {
    ok: false,
    error: "Paste JSON output from `npx worthit workload`."
  };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: "Invalid JSON. Copy the full JSON object from `npx worthit workload`."
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: "Expected a JSON object."
    };
  }
  const tokens = parsed.tokens || {};
  const workload = parsed.workload || {};
  const warnings = [];
  const periodDays = Math.max(1, num(parsed.period_days, 30));
  const hasRFC0008Spend = "subscription_usd" in parsed || "list_equivalent_usd" in parsed;
  const subUSD = optNum(parsed.subscription_usd);
  const listEqUSD = optNum(parsed.list_equivalent_usd);
  let spendUSD = 0;
  let spendIsMonthly = false;
  let spendBasis = "billed";
  if (hasRFC0008Spend) {
    if (subUSD !== null && subUSD > 0) {
      spendUSD = subUSD;
      spendIsMonthly = true;
      spendBasis = "billed";
    } else if (listEqUSD !== null && listEqUSD > 0) {
      spendUSD = listEqUSD;
      spendIsMonthly = false;
      spendBasis = "list_equivalent";
      if (subUSD === null) {
        warnings.push("Declared monthly subscription price was unknown (null); using API list-equivalent — adjust to your real monthly bill.");
      }
    } else if (subUSD === 0) {
      spendUSD = 0;
      spendIsMonthly = true;
      spendBasis = "billed";
    }
  } else {
    spendUSD = Math.max(0, num(parsed.spend_usd ?? parsed.monthly_spend_usd, 0));
    spendIsMonthly = parsed.monthly_spend_usd !== undefined;
    const basisRaw = String(parsed.spend_basis || "billed").toLowerCase();
    spendBasis = basisRaw === "list_equivalent" || basisRaw === "subscription" || basisRaw === "estimated" ? "list_equivalent" : "billed";
  }
  const inputUncached = Math.max(0, num(tokens.input_uncached ?? tokens.input, 0));
  const cacheRead = Math.max(0, num(tokens.cache_read ?? tokens.cached_input, 0));
  const cacheWrite = Math.max(0, num(tokens.cache_write, 0));
  const outputTotal = Math.max(0, num(tokens.output_total ?? tokens.output, 0));
  const reasoningOpt = optNum(tokens.output_reasoning ?? tokens.reasoning);
  const outputReasoning = reasoningOpt === null ? null : Math.max(0, Math.min(reasoningOpt, outputTotal));
  if (outputTotal <= 0 && spendUSD <= 0 && (listEqUSD ?? 0) <= 0) {
    return {
      ok: false,
      error: "JSON must include positive `tokens.output_total`, `subscription_usd`, or `list_equivalent_usd`."
    };
  }
  const activeHours = Math.max(1, num(workload.active_hours ?? workload.active_hours_per_month, Math.min(200, periodDays * 4)));
  const rawSessions = optNum(workload.p95_sessions_per_hour ?? workload.p95_concurrency ?? workload.peak_concurrency);
  const p95Conc = rawSessions === null ? 1 : Math.max(1, Math.round(rawSessions));
  if (rawSessions === null && "p95_sessions_per_hour" in workload) {
    warnings.push("No hourly session peak recorded (null); defaulted parallel sessions to 1.");
  }
  const rawP95Ctx = optNum(workload.p95_context_tokens);
  const rawMaxCtx = optNum(workload.max_context_tokens);
  if (rawP95Ctx === null && rawMaxCtx === null && ("p95_context_tokens" in workload || "max_context_tokens" in workload)) {
    warnings.push("Context histogram was empty (null); defaulted context window to 32K.");
  }
  const p95Ctx = Math.max(1024, Math.round(rawP95Ctx ?? rawMaxCtx ?? 32768));
  const maxCtx = Math.max(p95Ctx, Math.round(rawMaxCtx ?? rawP95Ctx ?? 32768));
  const needsVision = Boolean(workload.needs_vision);
  const proofRaw = typeof parsed.proof === "string" ? parsed.proof.toLowerCase() : undefined;
  const proof = proofRaw === "measured" || proofRaw === "floor" ? proofRaw : undefined;
  const daysWithLogs = optNum(parsed.days_with_logs) ?? undefined;
  const hasUnpriced = Boolean(parsed.has_unpriced);
  const rawMachines = parsed.machines;
  const machines = rawMachines && typeof rawMachines === "object" ? {
    read: Math.max(0, Math.round(num(rawMachines.read, 0))),
    missing: Math.max(0, Math.round(num(rawMachines.missing, 0))),
    left_out: Math.max(0, Math.round(num(rawMachines.left_out, 0)))
  } : undefined;
  return {
    ok: true,
    warnings,
    data: {
      period_days: periodDays,
      spend_usd: spendUSD,
      spend_is_monthly: spendIsMonthly,
      spend_basis: spendBasis,
      subscription_usd: hasRFC0008Spend ? subUSD : undefined,
      list_equivalent_usd: hasRFC0008Spend ? listEqUSD : undefined,
      has_unpriced: hasUnpriced,
      proof,
      days_with_logs: daysWithLogs,
      machines,
      tokens: {
        input_uncached: inputUncached,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        output_total: outputTotal,
        output_reasoning: outputReasoning
      },
      workload: {
        active_hours: activeHours,
        p95_concurrency: p95Conc,
        p95_context_tokens: p95Ctx,
        max_context_tokens: maxCtx,
        needs_vision: needsVision
      }
    }
  };
}

function sortedDecodePoints(map) {
  return Object.entries(map || {})
    .map(([k, v]) => ({ c: Number(k), tps: Number(v) }))
    .filter(p => Number.isFinite(p.c) && p.c >= 1 && Number.isFinite(p.tps) && p.tps > 0)
    .sort((a, b) => a.c - b.c);
}

function interpolateTps(points, targetC) {
  if (points.length === 0) return 0;
  if (targetC <= points[0].c) return points[0].tps;
  const last = points[points.length - 1];
  if (targetC >= last.c) return last.tps;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (targetC >= a.c && targetC <= b.c) {
      const t = (targetC - a.c) / (b.c - a.c);
      return a.tps + t * (b.tps - a.tps);
    }
  }
  return last.tps;
}

function perStreamTpsAt(entry, c) {
  const direct = sortedDecodePoints(entry.measured.per_stream_decode_tps || {});
  if (direct.length > 0) {
    return interpolateTps(direct, c);
  }
  const agg = sortedDecodePoints(entry.measured.decode_tps || {});
  if (agg.length === 0) return 0;
  return interpolateTps(agg, c) / Math.max(1, c);
}

function computeForDuty(entry, gpu, defs, opts, rigsNeeded, busyHoursMonth, activeHoursMonth, replaceableAPI, fits, alwaysOn) {
  const kwhRate = opts.kwh_rate_usd ?? defs.kwh_rate_usd;
  const rentH = alwaysOn
    ? 730
    : Math.min(730, Math.max(defs.rent_idle_factor * activeHoursMonth, busyHoursMonth / rigsNeeded));
  const rentUSD = rigsNeeded * (rentH * gpu.rent_usd_per_hr + defs.rent_storage_usd_month);
  const weekTrialUSD = rigsNeeded * (rentH / 4.35 * gpu.rent_usd_per_hr + defs.rent_storage_usd_month / 4.35);
  const isGPUOnly = entry.measured.power_scope === "gpu";
  const wIdle = entry.measured.wall_watts.idle + (isGPUOnly ? HOST_IDLE_WATTS_WHEN_GPU_ONLY : 0);
  const wSat = entry.measured.wall_watts.saturated + (isGPUOnly ? HOST_LOAD_WATTS_WHEN_GPU_ONLY : 0);
  const onH = alwaysOn ? 730 : Math.max(activeHoursMonth, busyHoursMonth / rigsNeeded);
  const idleH = Math.max(0, rigsNeeded * onH - busyHoursMonth);
  const kwh = (busyHoursMonth * wSat + idleH * wIdle) / 1000 * defs.power_overhead;
  const powerUSD = kwh * kwhRate;
  const capexUSD = rigsNeeded * (gpu.config_price_usd + (opts.need_host_rig ? gpu.host_rig_price_usd : 0));
  const buyUSD = capexUSD * (1 - defs.residual_pct) / defs.horizon_months + powerUSD;
  const monthlyNetSavings = replaceableAPI - powerUSD;
  const paybackMonths = monthlyNetSavings > 0 ? capexUSD / monthlyNetSavings : null;
  let verdict = "keep_api";
  if (!fits || replaceableAPI <= 0) {
    verdict = "keep_api";
  } else if (
    buyUSD <= 0.8 * replaceableAPI && replaceableAPI - buyUSD >= MIN_MONTHLY_SAVINGS_USD
    && paybackMonths !== null && paybackMonths <= 12 && buyUSD <= 0.8 * rentUSD && rigsNeeded <= 2
  ) {
    verdict = "buy";
  } else if (rentUSD <= 0.8 * replaceableAPI && replaceableAPI - rentUSD >= MIN_MONTHLY_SAVINGS_USD) {
    verdict = "rent";
  }
  return {
    rentUSD,
    buyUSD,
    powerUSD,
    kwh,
    capexUSD,
    paybackMonths,
    weekTrialUSD,
    verdict
  };
}

function pickSummaryVerdict(bestBuy, bestRent, replaceableAPI) {
  if (replaceableAPI <= 0) return "keep_api";
  const cheapestRent = bestRent ? bestRent.rentUSD : Infinity;
  if (
    bestBuy && bestBuy.buyUSD <= 0.8 * replaceableAPI && replaceableAPI - bestBuy.buyUSD >= MIN_MONTHLY_SAVINGS_USD
    && bestBuy.paybackMonths !== null && bestBuy.paybackMonths <= 12
    && bestBuy.buyUSD <= 0.8 * cheapestRent && bestBuy.rigsNeeded <= 2
  ) {
    return "buy";
  }
  if (bestRent && bestRent.rentUSD <= 0.8 * replaceableAPI && replaceableAPI - bestRent.rentUSD >= MIN_MONTHLY_SAVINGS_USD) {
    return "rent";
  }
  return "keep_api";
}

export function evaluateGPUEconomics(catalog, workload, opts) {
  const defs = { ...DEFAULT_ECONOMICS, ...(catalog.defaults || {}) };
  const missRate = opts.local_cache_miss_rate ?? defs.local_cache_miss_rate;
  const minStreamTps = opts.min_stream_tps ?? defs.min_stream_tps;
  const share = Math.max(0, Math.min(1, opts.replaceable_share));
  const scale = 30.42 / Math.max(1, workload.period_days);
  const outTok = Math.max(0, workload.tokens.output_total * scale);
  const prefillTok = Math.max(0, (workload.tokens.input_uncached + workload.tokens.cache_write + missRate * workload.tokens.cache_read) * scale);
  const activeH = Math.max(1, workload.workload.active_hours * scale);
  const monthlyAPI = workload.spend_is_monthly ? Math.max(0, workload.spend_usd) : Math.max(0, workload.spend_usd * scale);
  const monthlyListEq = workload.list_equivalent_usd !== null && workload.list_equivalent_usd !== undefined
    ? Math.max(0, workload.list_equivalent_usd * scale)
    : null;
  const replaceableAPI = share * monthlyAPI;
  const outMillions = outTok / 1e6;
  const rows = [];
  const altFitting = [];
  for (const entry of catalog.entries || []) {
    const gpu = catalog.gpus?.[entry.gpu];
    if (!gpu) continue;
    const decPts = sortedDecodePoints(entry.measured.decode_tps || {});
    const soloTps = decPts.length > 0 ? decPts[0].tps : 0;
    const satPt = decPts.length > 0 ? decPts[decPts.length - 1] : {
      c: 1,
      tps: 0
    };
    const prefillTps = Math.max(1, entry.measured.prefill_tps || 1);
    const fitFailures = [];
    if (workload.workload.max_context_tokens > entry.fit.context_tokens_per_slot) {
      fitFailures.push(`Context ${Math.round(workload.workload.max_context_tokens / 1024)}K exceeds ${Math.round(entry.fit.context_tokens_per_slot / 1024)}K slot`);
    }
    if (workload.workload.needs_vision && !entry.fit.vision) {
      fitFailures.push("No native vision");
    }
    // Find the greatest measured/interpolated concurrency that keeps each stream fast enough.
    let maxCAtSLA = 0;
    const maxSlots = Math.max(1, entry.fit.parallel_slots || 1);
    for (let c = 1; c <= maxSlots; c++) {
      if (perStreamTpsAt(entry, c) >= minStreamTps) {
        maxCAtSLA = c;
      } else {
        break;
      }
    }
    if (maxCAtSLA < 1) {
      fitFailures.push(`Below ${minStreamTps} tok/s stream SLA`);
    }
    const fits = fitFailures.length === 0;
    const busyH = (prefillTok / prefillTps + (soloTps > 0 ? outTok / soloTps : 0)) / 3600;
    const effC = Math.max(1, maxCAtSLA);
    const rigsNeeded = Math.max(1, Math.ceil(workload.workload.p95_concurrency / effC), Math.ceil(busyH / (0.7 * activeH)));
    const cur = computeForDuty(entry, gpu, defs, opts, rigsNeeded, busyH, activeH, replaceableAPI, fits, opts.always_on);
    const alt = computeForDuty(entry, gpu, defs, opts, rigsNeeded, busyH, activeH, replaceableAPI, fits, !opts.always_on);
    if (fits) {
      altFitting.push({
        rentUSD: alt.rentUSD,
        buyUSD: alt.buyUSD,
        paybackMonths: alt.paybackMonths,
        rigsNeeded
      });
    }
    const isGPUOnly = entry.measured.power_scope === "gpu";
    const wSatWall = (entry.measured.wall_watts.saturated + (isGPUOnly ? HOST_LOAD_WATTS_WHEN_GPU_ONLY : 0)) * defs.power_overhead;
    const ceilingRentSolo = soloTps > 0 ? gpu.rent_usd_per_hr / (soloTps * 3600) * 1e6 : 0;
    const ceilingRentSat = satPt.tps > 0 ? gpu.rent_usd_per_hr / (satPt.tps * 3600) * 1e6 : 0;
    const ceilingWhSat = satPt.tps > 0 ? wSatWall / (satPt.tps * 3600) * 1e6 : 0;
    let benchRentUSD = null;
    if (entry.bench && entry.bench.wall_s > 0) {
      benchRentUSD = entry.bench.wall_s / 3600 * gpu.rent_usd_per_hr;
    }
    rows.push({
      entry,
      gpu,
      fits,
      fit_failures: fitFailures,
      rigs_needed: rigsNeeded,
      max_c_at_sla: maxCAtSLA,
      solo_decode_tps: soloTps,
      saturated_decode_tps: satPt.tps,
      saturated_concurrency: satPt.c,
      busy_hours_month: busyH,
      worst_case_wait_s: workload.workload.max_context_tokens / prefillTps,
      monthly_rent_usd: cur.rentUSD,
      monthly_buy_usd: cur.buyUSD,
      monthly_power_usd: cur.powerUSD,
      monthly_kwh: cur.kwh,
      capex_usd: cur.capexUSD,
      cash_payback_months: cur.paybackMonths,
      week_trial_rent_usd: cur.weekTrialUSD,
      rent_usd_per_1m_out: outMillions > 0 ? cur.rentUSD / outMillions : 0,
      buy_usd_per_1m_out: outMillions > 0 ? cur.buyUSD / outMillions : 0,
      wh_per_1m_out: outMillions > 0 ? cur.kwh * 1000 / outMillions : 0,
      ceiling_rent_usd_per_1m_solo: ceilingRentSolo,
      ceiling_rent_usd_per_1m_sat: ceilingRentSat,
      ceiling_wh_per_1m_sat: ceilingWhSat,
      bench_rent_usd: benchRentUSD,
      verdict: cur.verdict,
      verdict_if_toggled_duty: alt.verdict,
      duty_sensitive: fits && cur.verdict !== alt.verdict
    });
  }
  rows.sort((a, b) => {
    if (a.fits !== b.fits) return a.fits ? -1 : 1;
    return Math.min(a.monthly_rent_usd, a.monthly_buy_usd) - Math.min(b.monthly_rent_usd, b.monthly_buy_usd);
  });
  const fitting = rows.filter(row => row.fits);
  const bestRent = fitting.length > 0 ? [...fitting].sort((a, b) => a.monthly_rent_usd - b.monthly_rent_usd)[0] : null;
  const bestBuy = fitting.length > 0 ? [...fitting].sort((a, b) => a.monthly_buy_usd - b.monthly_buy_usd)[0] : null;
  const bestOverall = fitting.length > 0 ? fitting[0] : null;
  const verdict = pickSummaryVerdict(bestBuy ? {
    buyUSD: bestBuy.monthly_buy_usd,
    paybackMonths: bestBuy.cash_payback_months,
    rigsNeeded: bestBuy.rigs_needed
  } : null, bestRent ? {
    rentUSD: bestRent.monthly_rent_usd
  } : null, replaceableAPI);
  const altBestRent = altFitting.length > 0 ? [...altFitting].sort((a, b) => a.rentUSD - b.rentUSD)[0] : null;
  const altBestBuy = altFitting.length > 0 ? [...altFitting].sort((a, b) => a.buyUSD - b.buyUSD)[0] : null;
  const altVerdict = pickSummaryVerdict(altBestBuy, altBestRent, replaceableAPI);
  const chosen = verdict === "buy" ? bestBuy : verdict === "rent" ? bestRent : bestOverall;
  return {
    monthly_api_usd: monthlyAPI,
    monthly_list_equivalent_usd: monthlyListEq,
    replaceable_api_usd: replaceableAPI,
    api_usd_per_1m_out: outMillions > 0 ? monthlyAPI / outMillions : 0,
    monthly_output_tokens: outTok,
    monthly_prefill_tokens: prefillTok,
    monthly_active_hours: activeH,
    spend_basis: workload.spend_basis,
    verdict,
    verdict_if_toggled_duty: altVerdict,
    best_overall: chosen,
    best_rent: bestRent,
    best_buy: bestBuy,
    duty_sensitive: verdict !== altVerdict,
    rows
  };
}

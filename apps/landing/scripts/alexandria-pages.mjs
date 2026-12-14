import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import {
  AA_SELF_EVAL_DISCLOSURE, CUSTOMER_MARGIN_NOTE, DIRECT_GPU_COST_LABEL, LUNA_COMPARATOR_FOOTNOTE,
} from '../alexandria/catalogs.js'

const base = '/alexandria/'
const assetRoot = new URL('../alexandria/', import.meta.url)

// CACHE BUSTING. automagik.si serves .css and .js with `max-age=14400`, so a browser keeps a
// stylesheet or a module for four hours after a deploy while the HTML (max-age=0) is new at
// once: new markup met an old stylesheet and the page came out unstyled. Every address below
// therefore carries `?v=` and the first 8 hex digits of a SHA-256 of what it serves, so a
// changed file is a new address and an unchanged one stays cached.
const sha8 = (...parts) => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex').slice(0, 8)
}
// A relative module address in a static import, a re-export or a dynamic import().
const MODULE_ADDRESS = /(\b(?:from|import)\s*\(?\s*)(['"])(\.\/[\w.-]+\.js)(?:\?v=[0-9a-f]{8})?\2/g
export const unstampModules = source => source.replace(MODULE_ADDRESS, '$1$2$3$2')
export const stampModules = (source, version) => source.replace(MODULE_ADDRESS, `$1$2$3?v=${version}$2`)

export function alexandriaAssetVersions() {
  const modules = readdirSync(assetRoot).filter(name => name.endsWith('.js')).sort()
    .map(name => [name, unstampModules(readFileSync(new URL(name, assetRoot), 'utf8'))])
  return {
    css: sha8(readFileSync(new URL('alexandria.css', assetRoot))),
    js: sha8(...modules.flatMap(([name, source]) => [name, '\0', source, '\0'])),
    modules,
  }
}
const tag = readFileSync(new URL('../assets/brand/open-intelligence/open-intelligence-tag.svg', import.meta.url), 'utf8').trim()

const home = `    <header class="alex-hero" aria-labelledby="hero-title">
      <div class="alex-sky" aria-hidden="true"><canvas id="alex-canvas" class="alex-canvas"></canvas></div>

      <section id="hero-chat" class="alex" aria-label="Talk to Alex" data-state="idle" data-phase="ready">
        <div class="alex-head">
          <div id="alex-orb" class="alex-orb" aria-hidden="true"></div>
          <h1 id="hero-title">Hi, I’m Alex.</h1>
          <p id="chat-presence" class="alex-presence">Ready · Instant · alex-voice</p>
          <p id="chat-meter" class="alex-meter" role="status" aria-live="polite" hidden></p>
        </div>
        <div id="chat-log" class="chat-log" role="log" aria-live="polite" aria-busy="false" aria-label="Conversation with Alex" tabindex="0"></div>
        <p id="chat-status" class="chat-status" role="status" hidden></p>
        <div id="chat-prompts" class="chips" role="group" aria-label="Things to ask Alex"></div>
        <form id="chat-form" class="chat-form">
          <div id="chat-attachment" class="attachment" hidden>
            <span id="chat-attachment-name" class="attachment-name"></span>
            <button id="chat-attachment-remove" class="attachment-remove" type="button" aria-label="Remove image" title="Remove image"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M6 6l8 8M14 6l-8 8"/></svg></button>
          </div>
          <div class="chatbar">
            <span class="chatbar-cue" aria-hidden="true">&gt;</span>
            <label class="sr-only" for="chat-input">Message Alex</label>
            <textarea id="chat-input" rows="1" maxlength="1200" placeholder="Ask Alex anything…" autocomplete="off"></textarea>
            <div class="chatbar-tools">
              <button id="chat-attach" class="chatbar-tool" type="button" aria-label="Attach an image" title="Attach an image, or paste or drop one"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="3" y="4" width="14" height="12" rx="2.5"/><circle cx="7.4" cy="8.4" r="1.3"/><path d="M3.6 14.2l3.9-3.5 2.8 2.4 2.5-2.1 3.6 3.2"/></svg></button>
              <button id="chat-mic" class="chatbar-tool" type="button" aria-label="Dictate a message" aria-pressed="false" title="Dictate a message"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="7.5" y="2.5" width="5" height="9" rx="2.5"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5"/></svg></button>
              <button id="chat-conversation" class="chatbar-talk" type="button" aria-pressed="false" title="Talk with Alex, hands-free"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M3 8.5v3M6.5 6v8M10 3.5v13M13.5 6.5v7M17 8.5v3"/></svg><span>Conversation</span></button>
              <button id="chat-stop" class="chatbar-stop" type="button" aria-label="Stop" title="Stop" hidden><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="6" y="6" width="8" height="8" rx="1.5"/></svg></button>
              <button id="chat-send" class="chatbar-send" type="submit" aria-label="Send" title="Send"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M10 15.5V4.5M5.5 9 10 4.5 14.5 9"/></svg></button>
            </div>
          </div>
          <input id="chat-file" type="file" accept="image/jpeg,image/png,image/webp" aria-label="Choose an image" hidden>
          <div class="alex-controls">
            <div id="chat-modes" class="modes" role="group" aria-label="Reasoning mode"></div>
            <button id="voice-lang" class="voice-lang" type="button" aria-label="Language and persona: Alex (English)">EN</button>
            <button id="chat-clear" class="alex-clear" type="button" hidden>Clear</button>
          </div>
          <p id="voice-status" class="voice-status" role="status" hidden></p>
        </form>
        <p class="disclosure">AI-generated by Qwen/Qwen4-35B-A3B (Apache-2.0) · Zero private chat storage · <a href="/privacy/">/privacy/</a></p>
        <a class="alex-cue" href="#alex-proof">Explore benchmarks, direct GPU costs &amp; Open Books <span aria-hidden="true">↓</span></a>
      </section>
    </header>

    <section id="alex-proof" class="section h2h-section" aria-labelledby="proof-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Frontier Context · AA Intelligence Index v5.0.2 · High Reasoning</p>
          <h2 id="proof-title">Open-Weight Performance &amp; Frontier Context</h2>
          <p>Alexandria’s open-weight intelligence, speed, and economics plotted alongside closed reference models at real-world high reasoning effort.</p>
        </div>
        <a class="button" href="/alexandria/benchmarks/">Explore Alex-Bench →</a>
      </div>
      <dl id="hero-proof" class="proof-figures proof-headline" aria-label="Alexandria in four figures"></dl>
      <div id="frontier-overview"></div>
      <dl id="proof-strip" class="proof-figures proof-strip" aria-label="Engineering receipts"></dl>
    </section>

    <section id="alex-routing" class="section routing-section" aria-labelledby="routing-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">One Model · Automatic Expert Routing</p>
          <h2 id="routing-title">One Alex. Automatic Expert Routing.</h2>
          <p>You call one API model — <code>model: "alex"</code> — instead of choosing between dozens of variants. Our compact decision router dispatches each prompt to specialized open-weight experts while keeping 99.4% prefix cache warm.</p>
        </div>
        <a class="button" href="/alexandria/models/">Models Leaderboard →</a>
      </div>
      <div id="alex-routing-home"></div>
    </section>

    <section class="highlights plinth" aria-labelledby="highlights-title">
      <div class="plinth-head">
        <h2 id="highlights-title">Verified catalog receipts</h2>
        <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
      </div>
      <p id="home-status" class="muted" role="status">Loading the bundled receipts…</p>
      <dl id="highlights" class="highlight-grid"></dl>
    </section>

    <section id="silicon-efficiency" class="section silicon-section" aria-labelledby="silicon-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Sustainability · Physical Silicon Roofline</p>
          <h2 id="silicon-title">Silicon Efficiency &amp; Energy Evolution</h2>
          <p>How close Alexandria runs to the physical memory-bandwidth ceiling — showing both the 14.5× energy gain already shipped and the exact physical headroom still left to optimize.</p>
        </div>
        <a class="button" href="/alexandria/open/#silicon-efficiency">Open Books energy ledger →</a>
      </div>
      <div id="silicon-efficiency-home"></div>
    </section>

    <section id="knowledge-areas" class="section knowledge-section" aria-labelledby="knowledge-title">
      <div class="section-heading">
        <div>
          <h2 id="knowledge-title">Knowledge Areas We Evolved — Alexandria vs. Frontier</h2>
          <p>How Alexandria specializes open-weight disciplines against closed frontier models and publishes weights it trains on Hugging Face under a permissive license.</p>
        </div>
        <a class="button" href="/alexandria/benchmarks/#knowledge-areas">Inspect full ledger →</a>
      </div>
      <div id="knowledge-areas-home"></div>
    </section>

    <section class="section directory-section" aria-labelledby="directory-title">
      <div class="section-heading">
        <div>
          <h2 id="directory-title">Explore Alexandria</h2>
        </div>
      </div>
      <div class="preview-grid">
        <article class="preview">
          <h3>Models &amp; Benchmarks</h3>
          <p>Compare closed reference models (high reasoning) and open-weight experts by AA v5.0.2 intelligence, speed, blended $/1M, energy, and silicon efficiency.</p>
          <a href="/alexandria/models/">Open Models Leaderboard →</a>
        </article>
        <article class="preview">
          <h3>Alex-Bench</h3>
          <p>Visual open-weight benchmarks across Realism Mark, Unfold Bench, and Artificial Analysis quantization curves.</p>
          <p id="benchmark-preview"></p>
          <a href="/alexandria/benchmarks/">See the charts →</a>
        </article>
        <article class="preview">
          <h3>Local Models &amp; GPU Recipes</h3>
          <p>Decide whether to stay on API, rent dedicated compute, or run local hardware — with verified GPU recipes and a rent-vs-buy calculator.</p>
          <div class="card-links"><a href="/alexandria/recipes/">GPU Recipes &amp; Local Guide →</a><a href="/alexandria/calculator/">Rent-vs-Buy Calculator →</a></div>
        </article>
        <article class="preview">
          <h3>Open Books</h3>
          <p>Pricing, the Commons contribution and public receipts. The carbon removal proposal stays inactive until the first verified retirement receipt is published.</p>
          <div class="card-links"><a href="/alexandria/open/">Read the Open Books →</a><a href="/alexandria/open.json">Open transparency feed (open.json)</a></div>
        </article>
      </div>
    </section>`

const models = `    <header class="hero hero-monument models-hero">
      <p class="epigraph">Open Intelligence Leaderboard</p>
      <h1>Models</h1>
      <p class="intro">Benchmark intelligence, decode speed, 3:1 blended pricing, and silicon energy across high-reasoning reference models and the open-weight experts behind <code>model: alex</code>.</p>
    </header>

    <dl id="models-kpis" class="proof-figures models-kpis" aria-label="Alex leaderboard highlights"></dl>

    <section class="models-meta-bar" aria-label="Catalog metadata and refresh controls">
      <dl class="models-meta-strip">
        <div><dt>Expert pool</dt><dd id="model-count">—</dd></div>
        <div><dt>List tax</dt><dd id="tax-rate">—</dd></div>
        <div><dt>Price version</dt><dd id="price-version">—</dd></div>
      </dl>
      <div class="models-meta-actions">
        <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
        <a class="models-feed-link" href="/alexandria/open.json">open.json</a>
        <button id="refresh-feeds" type="button" disabled>Refresh from GitHub</button>
      </div>
    </section>
    <p id="feed-status" class="muted models-feed-status" role="status">Loading the bundled catalogs…</p>
    <noscript><p>Enable JavaScript to sort benchmarks and filter open-weight experts.</p></noscript>

    <section class="section models-board-section" aria-labelledby="models-title">
      <div class="models-toolbar">
        <div id="models-view-tabs" class="choices" role="group" aria-label="Models page view">
          <button type="button" value="leaderboard" aria-pressed="true">Leaderboard (9)</button>
          <button id="experts" type="button" value="experts" aria-pressed="false">Expert Pool (25)</button>
        </div>
        <h2 id="models-title" class="sr-only">Model benchmarks and open-weight expert registry</h2>
      </div>

      <div id="leaderboard-panel">
        <div class="filter-bar models-filter-bar">
          <div id="lb-scope" class="choices" role="group" aria-label="Model license scope"></div>
          <label class="search" for="lb-search">Filter models
            <input id="lb-search" type="search" placeholder="Model, provider, or license" aria-controls="lb-rows">
          </label>
        </div>
        <p id="lb-count" class="muted models-count" role="status"></p>
        <div class="table-scroll aa-table-scroll" tabindex="0" role="region" aria-label="Models benchmark and pricing leaderboard, scroll for more columns">
          <table class="aa-table">
            <caption class="sr-only">Frontier reference models (high reasoning) and open-weight models ranked by AA Intelligence Index v5.0.2, decode speed, 3:1 blended price, and silicon energy</caption>
            <thead id="lb-head">
              <tr>
                <th scope="col" data-sort="model" aria-sort="none"><button type="button" class="sort-btn" data-sort="model">Model <span class="sort-dir" aria-hidden="true">↕</span></button></th>
                <th scope="col" data-sort="intelligence" aria-sort="descending"><button type="button" class="sort-btn" data-sort="intelligence">Intelligence <span class="sort-sub">AA v5.0.2</span> <span class="sort-dir" aria-hidden="true">↓</span></button></th>
                <th scope="col" data-sort="speedSort" aria-sort="none"><button type="button" class="sort-btn" data-sort="speedSort">Speed <span class="sort-sub">tok/s</span> <span class="sort-dir" aria-hidden="true">↕</span></button></th>
                <th scope="col" data-sort="blendedUsd" aria-sort="none"><button type="button" class="sort-btn" data-sort="blendedUsd">Blended $/1M <span class="sort-sub">3:1</span> <span class="sort-dir" aria-hidden="true">↕</span></button></th>
                <th scope="col">In / Out ($/1M)</th>
                <th scope="col" data-sort="whPer1m" aria-sort="none"><button type="button" class="sort-btn" data-sort="whPer1m">Energy &amp; Silicon <span class="sort-dir" aria-hidden="true">↕</span></button></th>
                <th scope="col">Audit</th>
              </tr>
            </thead>
            <tbody id="lb-rows"></tbody>
          </table>
        </div>
        <p class="h2h-notes models-footnote">AA Intelligence Index v5.0.2. Non-open reference models use high reasoning effort only (real-world production default). 3:1 blended price = (3×in + out)/4. External provider scores and list prices come from Artificial Analysis and official rate cards and are not audited by Alexandria.</p>
      </div>

      <div id="experts-panel" hidden>
        <div id="model-controls" hidden>
          <div class="filter-bar models-filter-bar">
            <div id="tiers" class="choices" role="group" aria-label="Expert category"></div>
            <label class="search" for="model-search">Filter experts
              <input id="model-search" type="search" placeholder="Expert ID, repo, or license" aria-controls="cards">
            </label>
          </div>
          <p id="results-count" class="muted models-count" role="status"></p>
        </div>
        <div class="table-scroll aa-table-scroll" tabindex="0" role="region" aria-label="Underlying open-weight expert pool behind model: alex, scroll for more columns">
          <table class="experts-table">
            <caption class="sr-only">Underlying open-weight experts routed automatically behind model: alex</caption>
            <thead>
              <tr>
                <th scope="col">Expert</th>
                <th scope="col">Open Weights</th>
                <th scope="col">Status</th>
                <th scope="col">Measured Speed</th>
                <th scope="col">Price ($/1M)</th>
                <th scope="col">Energy</th>
                <th scope="col">Sources</th>
              </tr>
            </thead>
            <tbody id="cards"></tbody>
          </table>
        </div>
        <p class="h2h-notes models-footnote">Open Intelligence pledge: every expert behind <code>model: alex</code> runs permissive open weights with pricing and measured results where available (Proposal for roles still in catalog_seed or specialist_target); any weights Alexandria trains or fine-tunes are published to Hugging Face under a permissive license. <strong>2× Carbon Removal</strong> remains <span class="badge proposal">Proposal</span> until the first public retirement receipt.</p>
      </div>
    </section>

    <section id="alex-context-tax-callout" class="section ct-callout-section" aria-labelledby="alex-context-tax-title" hidden></section>

    <section id="zelo-live-demo" class="section zelo-section" aria-labelledby="zelo-demo-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Live Open-Weight Specialist · weunfold/zelo v3</p>
          <h2 id="zelo-demo-title">Try weunfold/zelo Live</h2>
          <p>4.54B Apache-2.0 omni-modal System-1 guard for PT-BR/EN LGPD, PII extraction, 7Q triage, safe legal rewrite, and vision inspection. Runs greedy non-thinking decoding with zero private storage.</p>
        </div>
        <a class="button" href="/alexandria/recipes/">Serving Recipe (BF16 / FP8) →</a>
      </div>
      <div id="zelo-demo-host" class="zelo-demo-host"></div>
    </section>`

const benchBytes = readFileSync(new URL('data/alex-bench.json', assetRoot))
const benchFeed = JSON.parse(benchBytes)
const benchDigest = createHash('sha256').update(benchBytes).digest('hex')
const systems = benchFeed.verified_systems_receipts
const norms = systems.watch_your_norms
const stemkey = systems.stemkey_256_deep
const runtime = systems.public_runtime_code
const canonical = 'https://github.com/automagik-si/alexandria/blob/dev/'
const escapeText = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const receiptFile = path => path.split('/').at(-1)
const shaPrefix = hash => `SHA-256 ${hash.slice(0, 8)}…`
const normRows = [
  ['High', norms.high_effort, norms.high_effort.mean_out_tokens_delta_vs_k8_pct, 'k=8'],
  ['Xhigh', norms.xhigh_effort, norms.xhigh_effort.mean_out_tokens_delta_vs_xhigh_std_pct, 'xhigh standard'],
]

const normsCaveat = escapeText(norms.xhigh_effort.caveat)

const costLedger = `<article class="bt-diligence-card bt-cost-ledger" aria-labelledby="cost-ledger-title">
              <h3 id="cost-ledger-title">Cost &amp; Verbosity Ledger</h3>
              <p><strong>${DIRECT_GPU_COST_LABEL} · $0.0291/1M</strong> ($0.0232 in · $0.0023 cached · $0.0466 out). ${CUSTOMER_MARGIN_NOTE}</p>
              <p>At a 3:1 input-to-output blend, GPT-6 Luna xhigh’s $0.20/1M list rate is <strong>6.87×</strong> Alex’s direct GPU cost per blended token before margin and output-token verbosity.</p>
              <p>Artificial Analysis reports <strong>~205.1K output tokens per weighted task</strong> for stock Qwen4-35B-A3B (160.4K reasoning + 44.7K answer). <strong>USD/solved task = total spend across all attempts ÷ independently passed tasks.</strong> This comparison awaits the matched four-arm run.</p>
              <h4>Published E0 R7 · k=16 + Eq. 4 · n=${norms.battery_n} regression tasks</h4>
              <dl class="bt-data-rows">
                ${normRows.map(([effort, row, delta, baseline]) => `<div><dt>${effort}</dt><dd><strong>${row.solved}/${norms.battery_n} (${row.overall_acc_pct.toFixed(2)}%${effort === 'High' ? `, PT-BR ${row.ptbr_acc_pct.toFixed(1)}%` : ''})</strong> · ${row.mean_out_tokens.toLocaleString('en-US', { minimumFractionDigits: 1 })} mean output tokens (−${Math.abs(delta)}% vs ${baseline}) · <strong>$${row.direct_gpu_usd_per_solved_rp_pre_margin.toFixed(5)}</strong> direct GPU cost/solved (pre-margin), $${row.direct_gpu_usd_per_solved_od_pre_margin.toFixed(5)} on demand.</dd></div>`).join('\n                ')}
              </dl>
              <p><strong>AIME25 caveat.</strong> ${normsCaveat}</p>
            </article>`

function architecturePath(id, title, steps) {
  const rowHeight = 62
  const width = 320
  const height = rowHeight * steps.length - 14
  return `<article class="bt-diligence-card">
          <h3 id="${id}-title">${title}</h3>
          <svg class="bt-architecture-diagram" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="${id}-title ${id}-description">
            <desc id="${id}-description">${steps.map(([name, detail]) => escapeText(detail ? `${name} (${detail})` : name)).join(' → ')}</desc>
            ${steps.map(([name, detail], index) => {
              const y = index * rowHeight
              return `<g>
              <rect x="1" y="${y + 1}" width="${width - 2}" height="46" rx="8"/>
              <text x="160" y="${y + (detail ? 20 : 29)}">${escapeText(name)}</text>${detail ? `
              <text class="bt-architecture-detail" x="160" y="${y + 36}">${escapeText(detail)}</text>` : ''}${index < steps.length - 1 ? `
              <path d="M160 ${y + 49}v10m-4-4 4 4 4-4"/>` : ''}
            </g>`
            }).join('\n            ')}
          </svg>
        </article>`
}

const architecture = `<section class="section bt-architecture" id="architecture" aria-labelledby="architecture-title">
      <h2 id="architecture-title">Architecture &amp; receipts</h2>
      <p>Alex runs a Rust harness on inherited Qwen4 weights. The engine can apply the in-layer Eq. 4 hook and load optional modified expert slots.</p>
      <div class="bt-architecture-paths">
        ${architecturePath('serving-path', 'Serving path', [
          ['Request'],
          ['Rust harness & policy (Alex)'],
          ['Optional request router', 'Separate request-level infrastructure'],
          ['SGLang', 'Serving engine'],
          ['Qwen4-35B-A3B checkpoint', 'Base weights + in-layer Eq. 4 hook'],
          ['Optional modified expert tensors (.axp)', 'Changes only selected expert slots'],
          ['Grader & receipt', 'Separate evaluation infrastructure'],
        ])}
        ${architecturePath('axp-path', '.axp build &amp; activation path', [
          ['.axp build', 'Package modified expert slots'],
          ['Stage', 'Prepare the derived checkpoint'],
          ['fsync', 'Sync staged files to durable storage'],
          ['Atomic pointer swap', 'Activate the complete checkpoint'],
        ])}
      </div>
      <p><a class="button" href="${canonical}${systems.architecture_guide_path}">Read the architecture and benchmark guide</a></p>
      <p>The matched protocol freezes the same base checkpoint and harness. Stock uses native k=8. The calibrated arm adds k=16 and Eq. 4. The specialist arm adds a pinned .axp payload. The Multi-LoRA arm compares a different adaptation on the calibrated base. The optional request router is held off for these arms.</p>

      <h3>Published SHA-256 systems receipts &amp; public code</h3>
      <p><a href="${canonical}${systems.manifest_path}">MANIFEST.json</a> lists receipt digests. Compare a downloaded file with its listed digest using <code>sha256sum</code>.</p>
      <div class="bt-receipt-cards">
        <article class="bt-diligence-card">
          <h4>Watch Your Norms · k=16 + Eq. 4 · n=${norms.battery_n}</h4>
          <p>High solved <strong>157/210 (74.76%)</strong> with 17.7% fewer output tokens and $0.00117 direct GPU cost/solved (pre-margin). Xhigh solved <strong>161/210 (76.67%)</strong> with 8.8% fewer output tokens and $0.00180 direct GPU cost/solved (pre-margin).</p>
          <p><strong>${norms.e0_c1_override_proofs_passed}/6 E0-C1 proofs</strong> verified <code>observed_k == requested_k</code>. Clean <code>ignore_eos=True</code> decode-step speed from k=8 to k=16 rose +5.41% at B=1, +2.20% at B=8 and +0.83% at B=32.</p>
          <p><strong>AIME25 caveat.</strong> ${normsCaveat}</p>
          <p>Equal-k hook-off and hook-on timings are needed to isolate hook overhead. The E0-C5 run used <code>ignore_eos=False</code>. Use the clean receipt below for speed comparisons. Regression totals are team-reported and paired significance awaits the frozen item/seed matrix and confirmatory holdout.</p>
          <p>Eq. 4 scaling is credited to Ebing &amp; Glavas (EMNLP 2026). Alex contributed the in-layer implementation and expansion experiments. <a href="${norms.paper_url}">Read the paper</a>.</p>
          <ul>
            ${systems.receipts.filter(row => row.path !== stemkey.receipt_path).map(row => `<li><a href="${canonical}${row.path}">${receiptFile(row.path)}</a> · <code title="${row.sha256}">${shaPrefix(row.sha256)}</code></li>`).join('\n            ')}
            <li><a href="${norms.hook_source_url}">sglang_norm_topk_hook.py</a></li>
            <li><a href="${norms.upstream_issue_url}">SGLang #57122</a></li>
          </ul>
        </article>
        <article class="bt-diligence-card">
          <h4>StemKey-256-Deep · ${stemkey.bundle_mib} MiB</h4>
          <p>On the ${stemkey.holdout_n}-item holdout, R@5 was ${stemkey.recall_at_5_pct}% vs Qwen3-Embedding-0.6B at ${stemkey.qwen3_0_6b_recall_at_5_pct}%. Both reached R@10 ${stemkey.recall_at_10_pct}%. The Spin-Loop Detector caught ${stemkey.spin_loop_detector.tp}/200 true positives with ${stemkey.spin_loop_detector.fp} false positives.</p>
          <p><strong>Trails at R@1 ${stemkey.recall_at_1_pct.toFixed(2)}% vs ${stemkey.qwen3_0_6b_recall_at_1_pct}% and MRR ${stemkey.mrr} vs ${stemkey.qwen3_0_6b_mrr}.</strong> Use as a Top-5/10 candidate retriever with a downstream reranker. SoftGist M=8 remains <strong>${stemkey.softgist_m8_status}</strong> (n=40 QA holdout, 17.5% accuracy).</p>
          <p><a href="${canonical}${stemkey.receipt_path}">${receiptFile(stemkey.receipt_path)}</a> · <code title="${stemkey.receipt_sha256}">${shaPrefix(stemkey.receipt_sha256)}</code><br>Bundle <code title="${stemkey.bundle_sha256}">${shaPrefix(stemkey.bundle_sha256)}</code></p>
        </article>
        <article class="bt-diligence-card">
          <h4>Public Apache-2.0 runtime · automagik-si/alex</h4>
          <ul>
            <li><a href="${runtime.expert_splice_rs}">splice.rs</a> and <a href="${runtime.expert_crash_tests_rs}">crash.rs</a> cover checkpoint activation and crash recovery.</li>
            <li><a href="${runtime.dataguard_rs}">dataguard.rs</a> defines the DataGuard contract. <a href="${runtime.vault_crypto_rs}">vault/crypto.rs</a> implements a FIPS 204 algorithm. Module validation is a separate certification.</li>
            <li><a href="${runtime.simworld_dir}">SimWorld</a> contains the simulation and replay code.</li>
          </ul>
        </article>
      </div>
    </section>`

const benchmarks = `    <canvas id="bt-field" class="bt-field" aria-hidden="true"></canvas>
    <p id="benchmarks-status" class="load-alert" role="alert" hidden></p>

    <header class="bt-hero" id="top">
      <div class="bt-hero-copy">
        <button id="bt-hero-pulse" class="bt-hero-pulse" type="button">
          <span class="bt-pulse-dot" aria-hidden="true"></span>
          <span id="bt-hero-pulse-text"><strong>Published benchmark changes</strong> · loading live receipts…</span>
          <span id="bt-hero-pulse-date" class="bt-pulse-date">Live feed</span>
        </button>
        <h1 id="bt-hero-title" class="bt-hero-title">Meet Alex,<br><i>in real numbers.</i></h1>
        <p id="bt-hero-lead" class="bt-hero-lead">What it costs, what it burns, and what it gets right — walked through live by Alex himself.</p>
        <div class="bt-hero-actions">
          <button id="bt-hero-play" class="bt-hero-play" type="button">
            <svg viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="M3 1.5v11l9.5-5.5z"/></svg>
            <span>Play Alex’s guided tour</span>
          </button>
          <span id="bt-scroll-hint" class="bt-scroll-hint">or scroll to explore ↓</span>
          <a class="button bt-architecture-link" href="#architecture">Architecture &amp; receipts ↓</a>
        </div>
      </div>

      <div id="bt-hero-alex" class="bt-hero-alex">
        <button id="bt-hero-orb" class="bt-hero-orb" type="button" aria-label="Start Alex’s guided tour">
          <img src="/alexandria/assets/alex-rest-2x.webp" alt="Alex clay companion" width="216" height="214">
        </button>
        <span id="bt-hero-hint" class="bt-hero-hint">Live · Interactive</span>
        <p id="bt-hero-wake" class="bt-hero-wake">Hey! Tap me or scroll down — I’ll walk you through my latest published benchmark receipts.</p>
      </div>
    </header>

    <div id="bt-track" class="bt-track">
      <div class="bt-pin">
        <aside class="bt-sidebar" aria-label="Tour stops">
          <p id="bt-sidebar-kicker" class="bt-sidebar-kicker">Tour stops</p>
          <div class="bt-spine-wrap">
            <div class="bt-spine-bar" aria-hidden="true"><div id="bt-spine-fill" class="bt-spine-fill"></div></div>
            <ul id="bt-chapter-nav" class="bt-chapter-nav"></ul>
          </div>
          <button id="bt-auto-btn" class="bt-auto-btn" type="button" aria-pressed="false">
            <span id="bt-auto-ico" aria-hidden="true"></span>
            <span id="bt-auto-label">Auto-tour</span>
          </button>
        </aside>

        <div class="bt-stage" aria-label="Alex-Bench visual evidence">
          <section class="bt-scene is-on" data-scene="frontier" aria-labelledby="bt-h-frontier">
            <p class="bt-eyebrow">01 · Efficiency frontier</p>
            <h2 id="bt-h-frontier">Frontier intelligence vs. <i>what you pay</i></h2>
            <p class="bt-scene-sub">Artificial Analysis index scores and 3:1 blended rates. The hollow diamond marks Alex’s self-evaluated estimate outside the measured frontier.</p>
            <div class="bt-chart-card">
              <div id="bt-pareto-price"></div>
            </div>
            <p class="bt-diligence-note">${LUNA_COMPARATOR_FOOTNOTE}</p>
            <div id="bt-pareto-readout" class="bt-readout" aria-live="polite"></div>
          </section>

          <section class="bt-scene" data-scene="task-econ" aria-labelledby="bt-h-task-econ">
            <p class="bt-eyebrow">02 · Real task economics</p>
            <h2 id="bt-h-task-econ">What finishing a job costs — and <i>how long you wait</i></h2>
            <p class="bt-scene-sub">Artificial Analysis task figures are weighted per attempt. Alex’s matched Artificial Analysis task cost and time are pending a matched run.</p>
            <div class="bt-dual-grid">
              <div class="bt-chart-card">
                <div class="bt-sub-head">
                  <span class="bt-sub-title">Total cost per task (USD)</span>
                  <span class="bt-sub-note">Left is cheaper · log scale</span>
                </div>
                <div id="bt-pareto-cost"></div>
              </div>
              <div class="bt-chart-card">
                <div class="bt-sub-head">
                  <span class="bt-sub-title">Time to finish a task (minutes)</span>
                  <span class="bt-sub-note">Left is faster · linear scale</span>
                </div>
                <div id="bt-pareto-time"></div>
              </div>
            </div>
            <p class="bt-diligence-note">${LUNA_COMPARATOR_FOOTNOTE}</p>
            <article class="bt-diligence-card" aria-labelledby="task-comparators-title">
              <h3 id="task-comparators-title">Task comparators · 2026-12-11 snapshot</h3>
              <dl class="bt-data-rows">
                <div><dt>GPT-6 Luna xhigh</dt><dd>AA 23.00 · $0.10/task · 5.1m</dd></div>
                <div><dt>Claude Haiku 5.5 xhigh</dt><dd>AA 35.00 · $0.20/1M blended list rate · AA task cost and time breakdown pending</dd></div>
                <div><dt>Qwen4-35B-A3B</dt><dd>$0.55/task · 27.3m on the comparison page · 22.3m on the model summary · ~205.1K output tokens/task</dd></div>
                <div><dt>Alex</dt><dd>Task cost and time pending matched run</dd></div>
              </dl>
              <p>Sources: <a href="https://artificialanalysis.ai/models/comparisons/qwen4-35b-a3b-vs-gpt-6-luna">Artificial Analysis comparison</a> and <a href="https://artificialanalysis.ai/models/qwen4-35b-a3b">Qwen4 model summary</a>.</p>
            </article>
            ${costLedger}
          </section>

          <section class="bt-scene" data-scene="tasks" id="knowledge-areas" aria-labelledby="bt-h-tasks">
            <p class="bt-eyebrow">03 · Real-world skills</p>
            <h2 id="bt-h-tasks">What Alex is actually good at — <i>test it live</i></h2>
            <p class="bt-scene-sub">No vanity metrics. Plain human tasks, clean visual comparisons, and a live Try me button that runs a real random test on Alex right now.</p>
            <div id="bt-cap-grid" class="bt-cap-grid"></div>
          </section>

          <section class="bt-scene" data-scene="silicon" id="context-tax" aria-labelledby="bt-h-silicon">
            <p class="bt-eyebrow">04 · Silicon &amp; long sessions</p>
            <h2 id="bt-h-silicon">Turn 100 costs the same as <i>turn 1</i></h2>
            <p class="bt-scene-sub">Cloud APIs re-bill your growing chat history every turn. Our prefix cache reuses 99.3% of your session on dedicated silicon, keeping cost flat even at 239,000 tokens.</p>
            <div class="bt-chart-card">
              <svg class="bt-silicon-svg" viewBox="0 0 640 206" role="img" aria-label="Per-step cost comparison from 4K to 239K tokens showing flat Alex cost vs rising cloud API cost">
                <line x1="48" y1="24" x2="48" y2="162" stroke="var(--line)" stroke-width="1"/>
                <line x1="48" y1="162" x2="612" y2="162" stroke="var(--line)" stroke-width="1"/>
                <line x1="48" y1="58" x2="612" y2="58" stroke="var(--line)" stroke-dasharray="3 4"/>
                <line x1="48" y1="110" x2="612" y2="110" stroke="var(--line)" stroke-dasharray="3 4"/>
                <path d="M56 154 L168 138 L310 106 L462 66 L604 28" fill="none" stroke="var(--rubric)" stroke-width="2.6" stroke-linecap="round"/>
                <path d="M56 156 L604 155" fill="none" stroke="var(--olive)" stroke-width="3" stroke-linecap="round"/>
                <circle cx="604" cy="28" r="4.5" fill="var(--rubric)"/>
                <circle cx="604" cy="155" r="5" fill="var(--olive)"/>
                <text id="bt-sil-cloud-lbl" x="596" y="20" text-anchor="end" fill="var(--rubric)" font-family="var(--mono)" font-size="11" font-weight="600">Cloud API · $0.0772 / step</text>
                <text id="bt-sil-alex-lbl" x="596" y="144" text-anchor="end" fill="var(--olive)" font-family="var(--mono)" font-size="11" font-weight="600">Alex · $0.00046 / step (169× cheaper)</text>
                <text x="56" y="178" fill="var(--text-faint)" font-family="var(--mono)" font-size="10">4K</text>
                <text x="238" y="178" text-anchor="middle" fill="var(--text-faint)" font-family="var(--mono)" font-size="10">64K</text>
                <text x="420" y="178" text-anchor="middle" fill="var(--text-faint)" font-family="var(--mono)" font-size="10">131K</text>
                <text x="604" y="178" text-anchor="end" fill="var(--text-faint)" font-family="var(--mono)" font-size="10">239K</text>
                <text id="bt-sil-axis-lbl" x="330" y="198" text-anchor="middle" fill="var(--text-muted)" font-family="var(--interface)" font-size="11">Conversation length (tokens) · 99.3% cache reuse · 0.34–0.58s first token</text>
              </svg>
            </div>
            <div class="bt-kpi-row">
              <div class="bt-mini-kpi"><strong>169×</strong><span>cheaper at 239K tokens</span></div>
              <div class="bt-mini-kpi"><strong>0.34–0.58s</strong><span>time to first token</span></div>
              <div class="bt-mini-kpi"><strong>391 tok/s</strong><span>peak solo decode speed</span></div>
            </div>
          </section>

          <section class="bt-scene" data-scene="energy" aria-labelledby="bt-h-energy">
            <p class="bt-eyebrow">05 · Energy &amp; physical footprint</p>
            <h2 id="bt-h-energy">Ten novels on <i>half a teaspoon</i></h2>
            <p class="bt-scene-sub">One million output tokens (~10 novels or 2,000 long answers) burns 16.6 Wh at the wall (14.45 Wh batched GPU floor × 1.15 PUE). Here is what that looks like in things people actually know:</p>
            <div class="bt-en-strip">
              <p id="bt-en-bar-title" class="bt-en-strip-title">Wall-plug electricity per 1M output tokens (left is cleaner)</p>
              <div class="bt-en-bars">
                <div class="bt-en-row is-alex"><span>Alex</span><div class="bt-en-track"><div class="bt-en-fill"></div></div><span>16.6 Wh</span></div>
                <div class="bt-en-row"><span>Open peer</span><div class="bt-en-track"><div class="bt-en-fill is-peer"></div></div><span>~80 Wh</span></div>
                <div class="bt-en-row"><span>Frontier cloud</span><div class="bt-en-track"><div class="bt-en-fill is-cloud"></div></div><span>~300 Wh</span></div>
              </div>
              <p id="bt-en-grid-foot" class="bt-en-foot">Brazil hydro-heavy grid (90 gCO2e/kWh): 1.5 g CO2e per 1M tokens — less than boiling half a cup of tea.</p>
            </div>
            <div class="bt-fp-grid">
              <article class="bt-fp-card">
                <span class="bt-fp-tag">Cooling water · 1M tokens</span>
                <p class="bt-fp-val"><em>30 mL</em> — two tablespoons</p>
                <p class="bt-fp-desc">One 500-token answer uses 0.015 mL — a third of a single drop of water.</p>
                <div class="bt-fp-vs"><span>Frontier cloud (~300 Wh): 540 mL bottle</span><strong>18× less water</strong></div>
              </article>
              <article class="bt-fp-card">
                <span class="bt-fp-tag">Gasoline equivalent · 1M tokens</span>
                <p class="bt-fp-val"><em>1.9 mL</em> — half a teaspoon</p>
                <p class="bt-fp-desc">Ten full novels of output equals the fuel to drive an average car 22 meters.</p>
                <div class="bt-fp-vs"><span>Frontier cloud (~300 Wh): ~34 mL (~400 m)</span><strong>18× less fuel</strong></div>
              </article>
              <article class="bt-fp-card">
                <span class="bt-fp-tag">Phone battery · 1M tokens</span>
                <p class="bt-fp-val"><em>1.1</em> smartphone charges</p>
                <p class="bt-fp-desc">One reply costs 0.05% of a phone battery and $0.00004 to serve.</p>
                <div class="bt-fp-vs"><span>Frontier cloud (~300 Wh): ~20 phone charges</span><strong>1.1 vs 20</strong></div>
              </article>
              <article class="bt-fp-card">
                <span class="bt-fp-tag">Human brain · 500-token eco reply</span>
                <p class="bt-fp-val"><em>~1.5 sec</em> of human thought</p>
                <p class="bt-fp-desc">At the batched eco rate, 500 output tokens use about 30 joules. A human brain uses that much energy in about 1.5 seconds at 20 W.</p>
                <div class="bt-fp-vs"><span>Live energy shown on every reply</span><strong>~30 J / 500 tokens</strong></div>
              </article>
            </div>
          </section>

          <section class="bt-scene" data-scene="evolution" aria-labelledby="bt-h-evolution">
            <p class="bt-eyebrow">06 · Live daily evolution</p>
            <h2 id="bt-h-evolution">Did Alex improve <i>today?</i></h2>
            <p class="bt-scene-sub">Published feeds (SHA-256 digest) track each benchmark result over time.</p>
            <div id="bt-today-banner" class="bt-today-banner"></div>
            <div id="bt-evo-grid" class="bt-evo-grid"></div>
          </section>
        </div>

        <aside class="bt-chat" aria-label="Live Alex companion">
          <div id="bt-feed" class="bt-feed" role="log" aria-live="polite" aria-label="Conversation with Alex"></div>
          <div class="bt-alex-head">
            <button id="bt-alex-perch" class="bt-alex-perch" type="button" title="Tap Alex to talk about this stop" aria-label="Tap Alex to talk about this stop">
              <span id="bt-alex-glow" class="bt-alex-glow" aria-hidden="true"></span>
              <div id="bt-alex-sprite" class="bt-alex-sprite" role="img" aria-label="Alex expression: calm"></div>
            </button>
            <div class="bt-presence">
              <span id="bt-presence-wave" class="bt-presence-wave" hidden><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
              <span id="bt-presence-whisper" class="bt-presence-whisper">Tap Alex or scroll to explore</span>
            </div>
          </div>
          <form id="bt-form" class="bt-composer">
            <div class="bt-composer-row">
              <label class="sr-only" for="bt-input">Ask Alex anything</label>
              <input id="bt-input" class="bt-input" type="text" maxlength="1200" placeholder="Ask Alex anything…" autocomplete="off">
              <button class="bt-send-btn" type="submit" title="Send message" aria-label="Send message">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
              </button>
            </div>
            <div class="bt-composer-tools">
              <button id="bt-quick-try" class="bt-quick-try" type="button" title="Run a random live benchmark task">
                <span aria-hidden="true">+</span>
                <span id="bt-try-task-label">Try task</span>
              </button>
              <div class="bt-voice-tools">
                <button id="bt-voice-btn" class="bt-voice-btn" type="button" aria-pressed="false" title="Toggle Alex voice" aria-label="Toggle Alex voice">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>
                </button>
                <button id="bt-stop-voice" class="bt-stop-voice" type="button" hidden title="Stop speaking" aria-label="Stop speaking">×</button>
              </div>
            </div>
          </form>
        </aside>
      </div>
    </div>

    ${architecture}

    <section class="section bt-drawer-section" aria-label="Published receipts and methodology">
      <div class="bt-drawer-meta">
        <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
      </div>
      <details id="methodology-drawer" class="methodology-drawer">
        <summary id="bt-drawer-summary">Published receipts, methodology &amp; voice attribution</summary>
        <div class="methodology-body">
          <div class="methodology-actions">
            <button id="refresh-feeds" type="button" disabled>Refresh from GitHub</button>
            <p id="feed-status" class="muted" role="status"></p>
          </div>
          <p><strong>Published feeds (SHA-256 digest).</strong> Compare the SHA-256 of the response body to the digest from the <a href="/api/alexandria/metrics">Live Metrics DB API manifest</a> to check which bytes were served. Downloadable signed replay bundles ship separately with their run evidence. The bundled <a href="/alexandria/data/alex-bench.json">Alex-Bench snapshot</a> has SHA-256 <code class="bt-digest">${benchDigest}</code> and comes from <a href="https://github.com/automagik-si/alexandria/commit/909d5042995d11549c60093252e3b9222f04e60c">the pinned Alexandria commit</a>.</p>
          <p><strong>Alex’s AA v5.0.2 estimate is 24.75.</strong> ${escapeText(AA_SELF_EVAL_DISCLOSURE)}</p>
          <p><strong>Live narration.</strong> Alex’s live VoxCPM2 voice reads curated scripts for the six guided tour stops. Chat questions and <em>Try me</em> tasks run on <code>alex-eco</code>.</p>
          <p><strong>Physical equivalents</strong> The batched eco benchmark measured 14.45 Wh per million output tokens at the GPU, or 16.6 Wh at the wall with 1.15 PUE. Each live reply shows an energy estimate based on the serving route, token usage and cached prompt reads. The physical equivalents use 1.8 mL/Wh for cooling water, 8.9 Wh/mL for gasoline, 15 Wh for a phone charge and 20 W for the human brain.</p>
          <div class="methodology-feeds">
            <h3>Raw Canonical Feeds</h3>
            <ul class="data-links">
              <li><a href="/alexandria/data/alex-bench.json">alex-bench.json</a></li>
              <li><a href="/alexandria/data/engine-quality-ranking.json">engine-quality-ranking.json</a></li>
              <li><a href="/alexandria/data/power-trio-bench.json">power-trio-bench.json</a></li>
              <li><a href="/alexandria/data/decision-routers.json">decision-routers.json</a></li>
              <li><a href="/alexandria/data/model-cards.json">model-cards.json</a></li>
              <li><a href="/alexandria/open.json">open.json</a></li>
              <li><a href="/api/alexandria/metrics">Live Metrics DB API</a></li>
            </ul>
          </div>
          <p class="bt-voice-credit">Voice synthesis: openbmb/VoxCPM2 (Apache-2.0).</p>
        </div>
      </details>
    </section>`

const recipes = `    <header class="hero hero-monument models-hero">
      <p class="epigraph">Self-Hosting &amp; Hardware Recipes</p>
      <h1>Local Inference Recipes</h1>
      <p class="intro">Hardware-ranked local GPU recipes measured on real silicon — filter by your VRAM, sort by speed or energy, or ask <strong>Inference Alex</strong> to match your exact rig.</p>
      <div class="recipes-hero-actions">
        <a class="button" href="#recipes-catalog">Hardware Ranking Table ↓</a>
        <a class="button" href="#inference-alex">Ask Inference Alex ↓</a>
        <a class="button" href="https://github.com/automagik-si/alexandria/tree/dev/recipes" rel="noopener noreferrer">GitHub recipes/ ↗</a>
      </div>
    </header>

    <section id="inference-alex" class="section recipes-alex-section" aria-labelledby="recipes-alex-title" data-state="idle" data-phase="ready">
      <div class="recipes-alex-card">
        <div class="recipes-alex-head">
          <div class="recipes-alex-id">
            <span class="recipes-alex-dot" aria-hidden="true"></span>
            <div>
              <p class="eyebrow">Hardware Advisor · Open-Weight Qwen4-35B-A3B</p>
              <h2 id="recipes-alex-title">Inference Alex</h2>
            </div>
          </div>
          <p id="recipes-chat-presence" class="alex-presence">Ready · Instant · alex-voice</p>
        </div>
        <p class="recipes-alex-sub">Tell me your GPU, VRAM, single or multi-GPU topology, and workload — I match you to the highest-ranked verified recipe and exact launch flags.</p>
        <div id="recipes-chat-log" class="chat-log recipes-chat-log" role="log" aria-live="polite" aria-busy="false" aria-label="Conversation with Inference Alex" tabindex="0"></div>
        <p id="recipes-chat-status" class="chat-status" role="status" hidden></p>
        <div id="recipes-chat-prompts" class="chips recipes-chat-chips" role="group" aria-label="Hardware questions for Inference Alex"></div>
        <form id="recipes-chat-form" class="chat-form recipes-chat-form">
          <div class="chatbar">
            <span class="chatbar-cue" aria-hidden="true">&gt;</span>
            <label class="sr-only" for="recipes-chat-input">Ask Inference Alex about your hardware</label>
            <textarea id="recipes-chat-input" rows="1" maxlength="1200" placeholder="Tell me your GPU, VRAM, and workload (e.g. RTX 4090 24GB, 2× 4060 Ti, 96GB rig)…" autocomplete="off"></textarea>
            <div class="chatbar-tools">
              <button id="recipes-chat-stop" class="chatbar-stop" type="button" aria-label="Stop" title="Stop" hidden><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="6" y="6" width="8" height="8" rx="1.5"/></svg></button>
              <button id="recipes-chat-send" class="chatbar-send" type="submit" aria-label="Send" title="Send"><svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M10 15.5V4.5M5.5 9 10 4.5 14.5 9"/></svg></button>
            </div>
          </div>
          <div class="alex-controls">
            <div id="recipes-chat-modes" class="modes" role="group" aria-label="Reasoning mode"></div>
            <button id="recipes-chat-lang" class="voice-lang" type="button" aria-label="Language: Inference Alex (English)">EN</button>
            <button id="recipes-chat-clear" class="alex-clear" type="button" hidden>Clear</button>
          </div>
        </form>
        <p class="disclosure">AI-generated by Qwen/Qwen4-35B-A3B (Apache-2.0) grounded in live verified recipes · Zero private chat storage · <a href="/privacy/">/privacy/</a></p>
      </div>
    </section>

    <section id="recipes-catalog" class="section" aria-labelledby="recipes-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Curated Hardware Matrix · Zero Duplicate GPUs · Q4+ Weights Only</p>
          <h2 id="recipes-title">Recommended Local Inference Setups</h2>
          <p>One curated best recipe per model and GPU tier — showing VRAM needed, GPU used, inference engine, exact recipe, and real benchmark results. Switch to <strong>All Measured Runs</strong> to inspect every alternate profile.</p>
        </div>
        <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
      </div>
      <p id="recipes-status" class="muted" role="status">Loading curated GPU recipes…</p>
      <div id="recipes-controls" hidden>
        <div class="recipes-toolbar">
          <div class="recipes-control-row recipes-top-row">
            <div class="recipes-sort-group">
              <span class="control-label" id="recipe-scope-label">Table Scope</span>
              <div id="recipe-scope-tabs" class="choices" role="group" aria-labelledby="recipe-scope-label"></div>
            </div>
            <label class="search recipes-search" for="recipe-search">Search model, GPU, engine, or recipe
              <input id="recipe-search" type="search" placeholder="RTX 5090, 4060 Ti, Strata, Qwen4…" aria-controls="recipes-table-body">
            </label>
          </div>
          <div class="recipes-control-row">
            <span class="control-label" id="recipe-model-label">Curated Model</span>
            <div id="recipe-model-filters" class="choices" role="group" aria-labelledby="recipe-model-label"></div>
          </div>
          <div class="recipes-control-row">
            <span class="control-label" id="recipe-filter-label">VRAM / Capability</span>
            <div id="recipe-filters" class="choices" role="group" aria-labelledby="recipe-filter-label"></div>
          </div>
          <div class="recipes-control-row">
            <span class="control-label" id="recipe-sort-label">Rank By</span>
            <div id="recipe-sort" class="choices" role="group" aria-labelledby="recipe-sort-label"></div>
          </div>
        </div>
        <p id="recipes-count" class="muted models-count" role="status"></p>
      </div>
      <div id="recipes-table-wrap" class="table-scroll aa-table-scroll recipes-table-scroll" tabindex="0" role="region" aria-label="Curated local GPU inference recipes ranking table">
        <table class="aa-table recipes-rank-table">
          <caption class="sr-only">Curated local inference setups ranked by model, VRAM needed, GPU used, inference engine, recipe, and measured benchmark results</caption>
          <thead>
            <tr>
              <th scope="col" class="rcp-col-rank">#</th>
              <th scope="col" class="rcp-col-model">Model &amp; Best For</th>
              <th scope="col" class="rcp-col-vram">VRAM</th>
              <th scope="col" class="rcp-col-gpu">GPU Used</th>
              <th scope="col" class="rcp-col-stack">Engine</th>
              <th scope="col" class="rcp-col-recipe">Recipe</th>
              <th scope="col" class="rcp-col-bench">Benchmark Results</th>
              <th scope="col" class="rcp-col-actions">Cost &amp; Alex</th>
            </tr>
          </thead>
          <tbody id="recipes-table-body"></tbody>
        </table>
      </div>
    </section>

    <section id="local-readiness" class="section" aria-labelledby="readiness-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Decision Guide</p>
          <h2 id="readiness-title">Is It Time to Run Local Models?</h2>
          <p>Start with your real monthly token bill (run <code>npx worthit workload</code> locally to measure it), then match your spend and privacy profile:</p>
        </div>
        <a class="button" href="/alexandria/calculator/">Open Rent-vs-Buy Calculator →</a>
      </div>
      <div class="readiness-grid">
        <article class="readiness-card">
          <p class="eyebrow">Under $100 / month</p>
          <h3>Stay on API</h3>
          <p>For <code>model: alex</code>, ${DIRECT_GPU_COST_LABEL} is $0.0291/1M blended ($0.0232 in · $0.0023 cached · $0.0466 out). ${CUSTOMER_MARGIN_NOTE}</p>
          <a href="/alexandria/models/">Compare API economics →</a>
        </article>
        <article class="readiness-card">
          <p class="eyebrow">$100 – $350 / month or burst privacy</p>
          <h3>Rent a Dedicated GPU</h3>
          <p>Spin up an isolated single-GPU instance from $0.18–$1.22/hr when active and sleep when idle — zero upfront CapEx with full context control.</p>
          <a href="/alexandria/calculator/">Simulate rental vs API →</a>
        </article>
        <article class="readiness-card is-highlight">
          <p class="eyebrow">Over $350 / month or offline sovereignty</p>
          <h3>Buy Local Hardware</h3>
          <p>32–96 GB single-GPU workstations fit <code>Qwen/Qwen4-35B-A3B</code> in 4-bit with BF16/FP8 KV — cash payback under 12 months on heavy team workloads.</p>
          <a href="/alexandria/calculator/">Calculate exact payback →</a>
        </article>
      </div>
    </section>`

const calculator = `    <header class="hero hero-monument">
      <p class="epigraph">Local Models · Hardware Economics</p>
      <h1>GPU Rent-vs-Buy Calculator</h1>
      <p class="intro">Compare replaceable API spend, GPU rental, and local ownership on your exact workload and duty cycle — starting with the RTX 5090.</p>
    </header>
    <p id="calculator-status" class="muted" role="status">Loading measured GPU configurations…</p>
    <noscript><p>Enable JavaScript to calculate GPU costs.</p></noscript>
    <div id="calculator-content" hidden>
      <section class="spotlight" aria-labelledby="reference-title">
        <div>
          <p class="eyebrow">Reference GPU · <a href="/alexandria/recipes/">Browse all GPU Recipes →</a></p>
          <h2 id="reference-title"></h2>
        </div>
        <dl class="spotlight-metrics" id="reference-metrics"></dl>
      </section>
      <div class="calculator-grid">
        <div class="settings">
          <h2>Workload</h2>
          <div id="presets" class="choices" role="group" aria-label="Workload preset"></div>
          <p id="workload-summary" class="muted"></p>

          <details class="import-panel">
            <summary>Import a Worthit workload</summary>
            <p id="worthit-help">Paste JSON from <code>npx worthit workload</code>. The export stays in this browser.</p>
            <label for="worthit-json">Worthit JSON</label>
            <textarea id="worthit-json" rows="5" spellcheck="false" autocomplete="off" aria-describedby="worthit-help"></textarea>
            <button id="import-workload" type="button">Apply workload</button>
            <div id="import-status" role="status"></div>
          </details>

          <div id="calculator-controls" class="calculator-controls">
            <label for="replaceable">Replaceable API spend <output id="replaceable-value" for="replaceable">80%</output></label>
            <input id="replaceable" type="range" min="0" max="100" value="80">
            <fieldset class="duty">
              <legend>Duty cycle</legend>
              <label><input type="radio" name="duty" value="sleep" checked> On-demand / sleep</label>
              <label><input type="radio" name="duty" value="always"> 24/7 always-on</label>
            </fieldset>
            <label class="check"><input id="host-rig" type="checkbox" checked> Include host rig</label>
            <div class="numeric-settings">
              <label for="electricity">Electricity ($/kWh)
                <input id="electricity" type="number" min="0" step="any" required>
              </label>
              <label for="cache-miss">Cache miss rate (%)
                <input id="cache-miss" type="number" min="0" max="100" step="any" required>
              </label>
            </div>
            <p id="settings-status" class="warning" role="status" hidden></p>
          </div>
        </div>
        <section id="verdict" class="verdict" aria-label="Calculator verdict" aria-live="polite"></section>
      </div>

      <div class="section-heading comparison-heading">
        <div>
          <h2>Measured GPU configurations</h2>
          <p id="methodology"></p>
        </div>
        <div class="comparison-options">
          <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
          <label class="check"><input id="include-niche" type="checkbox"> Include multi-GPU, modded &amp; mining rigs</label>
          <label class="check"><input id="show-incompatible" type="checkbox" checked> Show incompatible GPUs</label>
        </div>
      </div>
      <div class="table-scroll" tabindex="0" role="region" aria-label="GPU comparison, scroll for more columns">
        <table>
          <caption class="sr-only">Monthly GPU costs, measured decode rates, and self-host recipes</caption>
          <thead>
            <tr>
              <th scope="col">GPU</th>
              <th scope="col">Engine / quant</th>
              <th scope="col">Fit / rigs</th>
              <th scope="col">Decode tok/s</th>
              <th scope="col">Rent / mo</th>
              <th scope="col">Buy / mo &amp; payback</th>
              <th scope="col">Cost / 1M out</th>
              <th scope="col">Wh / 1M out</th>
              <th scope="col">Self-host</th>
            </tr>
          </thead>
          <tbody id="gpu-rows"></tbody>
        </table>
      </div>
      <p id="recipe-status" class="muted" role="status"></p>
    </div>`

const open = `    <header class="hero hero-monument">
      <p class="epigraph">Open Books &amp; Charter Honesty</p>
      <h1>Open Books</h1>
      <p class="intro">See how Alexandria prices inference, shares savings, and reports its commitments under the Open Intelligence Charter.</p>
    </header>
    <p id="open-status" class="muted" role="status">Loading the transparency feed…</p>

    <section class="section" aria-labelledby="economics-title">
      <div class="section-heading">
        <h2 id="economics-title">Fair Economics</h2>
        <span id="live-metrics-status" class="metrics-pill-host" role="status" aria-live="polite"></span>
      </div>
      <dl id="open-economics" class="ledger-grid"></dl>
    </section>
    <section id="silicon-efficiency" class="section silicon-section" aria-labelledby="silicon-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow">Sustainability · Physical Silicon Roofline</p>
          <h2 id="silicon-title">Silicon Efficiency &amp; Energy Evolution</h2>
          <p>Measured watt-hours per 1M output tokens compared directly against the 100% physical memory-bandwidth ceiling, showing how much optimization room remains in silicon physics.</p>
        </div>
      </div>
      <div id="silicon-efficiency-open"></div>
    </section>
    <section class="section" aria-labelledby="ledger-title">
      <div class="section-heading"><h2 id="ledger-title">Charter Honesty Ledger</h2></div>
      <dl id="open-ledger" class="ledger-grid"></dl>
    </section>
    <section class="section" aria-labelledby="data-title">
      <div class="section-heading"><h2 id="data-title">Public feeds and source</h2></div>
      <ul class="data-links">
        <li><a href="/alexandria/open.json">Open transparency feed (open.json)</a></li>
        <li><a href="/alexandria/data/model-cards.json">Model cards</a></li>
        <li><a href="/alexandria/data/alex-bench.json">Alex-Bench ledger</a></li>
        <li><a href="/alexandria/data/power-trio-bench.json">Power-Trio &amp; MM cache bench</a></li>
        <li><a href="/alexandria/data/decision-routers.json">Decision Router shootout</a></li>
        <li><a href="/alexandria/data/gpu-economics.json">GPU economics</a></li>
        <li><a href="/alexandria/data/engine-quality-ranking.json">Realism Mark ranking</a></li>
        <li><a href="/api/alexandria/metrics">Live Metrics DB API</a></li>
        <li><a href="https://github.com/automagik-si/alexandria">Alexandria on GitHub ↗</a></li>
      </ul>
    </section>`

const pages = [
  { file: '', id: 'home', nav: 'Overview', title: 'Alexandria', description: 'Open Intelligence unified model: alex automatically routed across open-weight experts, with live benchmarks and silicon economics.', body: home },
  { file: 'models/', id: 'models', nav: 'Models', title: 'Models', description: 'Open Intelligence models leaderboard ranked by AA v5.0.2 intelligence, speed, 3:1 blended price, energy, and silicon efficiency.', body: models },
  { file: 'benchmarks/', id: 'benchmarks', nav: 'Alex-Bench', title: 'Alex-Bench', description: 'Open Intelligence visual benchmarks across Realism Mark, Unfold Bench, and Artificial Analysis quantization curves.', body: benchmarks },
  { file: 'recipes/', id: 'recipes', nav: 'GPU Recipes', title: 'Local Models & GPU Recipes', description: 'Open Intelligence local-model readiness guide and verified GPU self-hosting recipes.', body: recipes },
  { file: 'calculator/', id: 'calculator', nav: 'Calculator', title: 'GPU Rent-vs-Buy Calculator', description: 'Open Intelligence GPU rent, buy, and payback estimates starting with the RTX 5090.', body: calculator },
  { file: 'open/', id: 'open', nav: 'Open Books', title: 'Open Books', description: 'Open Intelligence pricing, the Commons, and Charter commitments.', body: open },
]

function renderNav(activeId) {
  const localActive = activeId === 'recipes' || activeId === 'calculator'
  return `        <a href="${base}"${activeId === 'home' ? ' aria-current="page"' : ''}>Overview</a>
        <a href="${base}models/"${activeId === 'models' ? ' aria-current="page"' : ''}>Models</a>
        <a href="${base}benchmarks/"${activeId === 'benchmarks' ? ' aria-current="page"' : ''}>Alex-Bench</a>
        <details class="nav-menu"${localActive ? ' data-active="true"' : ''}>
          <summary class="nav-menu-trigger">Local Models <span class="nav-caret" aria-hidden="true">▾</span></summary>
          <div class="nav-menu-panel">
            <a href="${base}recipes/#local-readiness"><strong>Is It Time to Go Local?</strong><span>API vs rent vs buy decision guide</span></a>
            <a href="${base}recipes/"${activeId === 'recipes' ? ' aria-current="page"' : ''}><strong>GPU Recipes</strong><span>Verified hardware configs &amp; deploy commands</span></a>
            <a href="${base}calculator/"${activeId === 'calculator' ? ' aria-current="page"' : ''}><strong>Rent-vs-Buy Calculator</strong><span>Compare API, rental, and local ownership</span></a>
          </div>
        </details>
        <a href="${base}open/"${activeId === 'open' ? ' aria-current="page"' : ''}>Open Books</a>`
}

export const alexandriaDiscovery = [
  ...pages.map(({ file, title, description }) => [base + file, file ? `Alexandria ${title}` : title, description]),
  [`${base}open.json`, 'Alexandria open.json', 'Machine-readable Open Intelligence transparency feed for Fair Economics, open-weight provenance, and Charter commitments.'],
]

const ALEX_OG_IMAGE = 'https://automagik.si/icon-512.png'
const ALEX_OG_ALT = 'Automagik three-colour triskelion mark on a deep plum ground'
const ALEX_ORG_SAME_AS = ['https://github.com/automagik-si']
const ALEX_ECOSYSTEM_MENTIONS = [
  { '@type': 'Organization', name: 'Namastex Labs', url: 'https://namastex.ai' },
  { '@type': 'Organization', name: 'we unfold', url: 'https://weunfold.ai' },
  { '@type': 'SoftwareApplication', name: 'Workit', url: 'https://workit.automagik.si' },
  { '@type': 'SoftwareApplication', name: 'Arca', url: 'https://arca.automagik.si' },
]
const escapeAttr = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const serializeJsonLd = data => `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`

function alexandriaJsonLd({ id, title, description, url }) {
  const org = {
    '@type': 'Organization',
    '@id': 'https://automagik.si/#organization',
    name: 'Automagik',
    url: 'https://automagik.si/',
    logo: ALEX_OG_IMAGE,
    description: 'Open building blocks of superintelligence, operated by Namastex Labs and part of we unfold.',
    parentOrganization: { '@type': 'Organization', name: 'Namastex Labs', url: 'https://namastex.ai' },
    memberOf: { '@type': 'Organization', name: 'we unfold', url: 'https://weunfold.ai' },
    sameAs: ALEX_ORG_SAME_AS,
  }
  if (id === 'home') {
    const appId = `${url}#software`
    return serializeJsonLd({
      '@context': 'https://schema.org',
      '@graph': [
        org,
        {
          '@type': 'WebPage',
          name: 'Alexandria | Open Intelligence',
          url,
          description,
          isPartOf: { '@id': 'https://automagik.si/#website' },
          publisher: { '@id': 'https://automagik.si/#organization' },
          mainEntity: { '@id': appId },
          mentions: ALEX_ECOSYSTEM_MENTIONS,
        },
        {
          '@type': 'SoftwareApplication',
          '@id': appId,
          name: 'Alexandria',
          url,
          applicationCategory: 'DeveloperApplication',
          operatingSystem: 'Web',
          license: 'https://www.apache.org/licenses/LICENSE-2.0',
          description,
          publisher: { '@id': 'https://automagik.si/#organization' },
          sameAs: ['https://github.com/automagik-si/alexandria', 'https://github.com/automagik-si/alex'],
        },
      ],
    })
  }
  return serializeJsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      org,
      {
        '@type': 'WebPage',
        name: `${title} | Alexandria`,
        url,
        description,
        isPartOf: { '@id': 'https://automagik.si/#website' },
        publisher: { '@id': 'https://automagik.si/#organization' },
        mentions: ALEX_ECOSYSTEM_MENTIONS,
      },
    ],
  })
}

export function alexandriaPages(weUnfold) {
  const version = alexandriaAssetVersions()
  const stamped = version.modules.map(([name, source]) => [`alexandria/${name}`, stampModules(source, version.js)])
  return [...stamped, ...pages.map(({ file, id, title, description, body }) => {
    const fullTitle = id === 'home' ? 'Alexandria | Open Intelligence' : `${title} | Alexandria`
    const url = `https://automagik.si${base}${file}`
    return [
      `alexandria/${file}index.html`,
      `<!doctype html>
<html lang="en" data-theme="night">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${fullTitle}</title>
  <meta name="description" content="${escapeAttr(description)}">
  <link rel="canonical" href="${url}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Automagik">
  <meta property="og:title" content="${escapeAttr(fullTitle)}">
  <meta property="og:description" content="${escapeAttr(description)}">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="${ALEX_OG_IMAGE}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="512">
  <meta property="og:image:height" content="512">
  <meta property="og:image:alt" content="${ALEX_OG_ALT}">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${escapeAttr(fullTitle)}">
  <meta name="twitter:description" content="${escapeAttr(description)}">
  <meta name="twitter:image" content="${ALEX_OG_IMAGE}">
  <meta name="twitter:image:alt" content="${ALEX_OG_ALT}">
  ${alexandriaJsonLd({ id, title, description, url })}
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <meta name="theme-color" content="#0b0d12">
  <link rel="stylesheet" href="/alexandria/alexandria.css?v=${version.css}">
  <script src="/alexandria/theme.js?v=${version.js}"></script>
  <script type="module" src="/alexandria/alexandria.js?v=${version.js}"></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="wrap header-inner">
      <div class="brand-group">
        <a class="brand" href="/" aria-label="Automagik home">
          <img class="brand-ink" src="/assets/brand/automagik-lockup-three-colours-ink-header.svg" alt="Automagik" width="192" height="31">
          <img class="brand-cream" src="/assets/brand/automagik-lockup-three-colours-cream-header.svg" alt="Automagik" width="192" height="31">
        </a>
        <a class="site-name" href="/alexandria/">Alexandria</a>
      </div>
      <nav aria-label="Alexandria">
${renderNav(id)}
      </nav>
${id === 'benchmarks' ? `      <div class="bt-header-tools">
        <div class="bt-lang-flags" role="group" aria-label="Page language">
          <button type="button" class="bt-flag-btn" data-set-lang="pt-BR" aria-pressed="false" title="Português (Brasil)" aria-label="Português (Brasil)">
            <svg viewBox="0 0 24 16" aria-hidden="true"><rect width="24" height="16" fill="#009b3a"/><polygon points="12,2 22,8 12,14 2,8" fill="#ffdf00"/><circle cx="12" cy="8" r="3.4" fill="#002776"/><path d="M9 7.6c2-.7 4.2-.5 6 .6" stroke="#fff" stroke-width="0.9" fill="none"/></svg>
          </button>
          <button type="button" class="bt-flag-btn" data-set-lang="en" aria-pressed="true" title="English" aria-label="English">
            <svg viewBox="0 0 24 16" aria-hidden="true"><rect width="24" height="16" fill="#b22234"/><path d="M0 2.4h24M0 5.4h24M0 8.4h24M0 11.4h24M0 14.4h24" stroke="#fff" stroke-width="1.3"/><rect width="10.5" height="8.5" fill="#3c3b6e"/></svg>
          </button>
          <button type="button" class="bt-flag-btn" data-set-lang="es" aria-pressed="false" title="Español" aria-label="Español">
            <svg viewBox="0 0 24 16" aria-hidden="true"><rect width="24" height="16" fill="#aa151b"/><rect y="4" width="24" height="8" fill="#f1bf00"/></svg>
          </button>
        </div>
        <button id="theme-switch" class="theme-sw" type="button" aria-label="Switch to Day theme" data-mode-now="night"><span class="ts-ico" aria-hidden="true"></span><span id="theme-switch-label">Day</span></button>
      </div>` : `      <button id="theme-switch" class="theme-sw" type="button" aria-label="Switch to Day theme" data-mode-now="night"><span class="ts-ico" aria-hidden="true"></span><span id="theme-switch-label">Day</span></button>`}
    </div>
  </header>

  <main id="main" class="${id === 'benchmarks' ? 'wrap bt-main' : 'wrap'}" data-alex-page="${id}">
${body}
  </main>

  <footer class="site-footer">
    <div class="wrap footer-inner">
      <div>
        <p>${weUnfold.partOf.replace(weUnfold.name, `<a href="${weUnfold.url}">${weUnfold.name}</a>`)}</p>
        <p>${weUnfold.openIntelligence}</p>
      </div>
      <a class="oi-tag" href="https://weunfold.ai/initiatives/alexandria/">
        ${tag}
      </a>
    </div>
  </footer>
</body>
</html>
`,
    ]
  })]
}

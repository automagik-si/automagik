import { readFileSync } from 'node:fs'

const base = '/alexandria/'
const tag = readFileSync(new URL('../assets/brand/open-intelligence/open-intelligence-tag.svg', import.meta.url), 'utf8').trim()

const home = `    <header class="hero hero-home">
      <h1>Alexandria</h1>
      <p class="intro">Open Intelligence — open-weight models, three honest benchmarks, and real RTX 5090 hardware economics.</p>
      <div class="hero-actions">
        <a class="button primary" href="/alexandria/models/">Browse 25 Models</a>
        <a class="button" href="/alexandria/benchmarks/">Explore Alex-Bench</a>
        <a class="button" href="/alexandria/calculator/">RTX 5090 Calculator</a>
      </div>
    </header>

    <section class="highlights" aria-labelledby="highlights-title">
      <h2 id="highlights-title">Live highlights</h2>
      <p id="home-status" class="muted" role="status">Loading the bundled receipts…</p>
      <dl id="highlights" class="highlight-grid"></dl>
    </section>

    <div class="preview-grid">
      <article class="preview">
        <h2>Model Cards</h2>
        <p>See the open weights, licenses, and measured receipts behind each role.</p>
        <ul id="verified-preview" class="role-list" aria-label="Live verified roles"></ul>
        <a href="/alexandria/models/">View all 25 roles →</a>
      </article>
      <article class="preview">
        <h2>Alex-Bench</h2>
        <p>Unfold Bench tests personal agents, Realism Mark measures agentic output, and Artificial Analysis provides an independent industry comparison.</p>
        <p id="benchmark-preview"></p>
        <a href="/alexandria/benchmarks/">See the benchmarks →</a>
      </article>
      <article class="preview">
        <h2>RTX 5090 GPU Calculator</h2>
        <p id="calculator-preview">Compare rental and ownership costs using the measured 1× NVIDIA GeForce RTX 5090 32GB.</p>
        <p>Import a local <code>npx worthit workload</code> export in your browser.</p>
        <a href="/alexandria/calculator/">Run the calculator →</a>
      </article>
      <article class="preview">
        <h2>Open Books</h2>
        <p>Inspect pricing, the Commons contribution, and public receipts. The carbon removal proposal stays inactive until the first verified retirement receipt is published.</p>
        <div class="card-links"><a href="/alexandria/open/">Read the Open Books →</a><a href="/alexandria/open.json">Open transparency feed (open.json)</a></div>
      </article>
    </div>`

const models = `    <header class="hero">
      <h1>Model Cards</h1>
      <p class="intro">Explore the models, licenses, economics, and measured receipts behind Alexandria’s Open Intelligence catalog.</p>
    </header>

    <section class="pledge" aria-labelledby="pledge-title">
      <h2 id="pledge-title">The Open Intelligence pledge</h2>
      <p>We show the open weights behind each Alex role, with pricing and measured results where
        available (Proposal for roles still in catalog_seed or specialist_target). When we train
        or fine-tune our own weights, we’ll publish them on Hugging Face under a permissive
        license and credit upstream contributors.</p>
      <dl class="pledge-data">
        <div><dt>Catalog roles</dt><dd id="model-count">—</dd></div>
        <div><dt>Effective tax rate</dt><dd id="tax-rate">—</dd></div>
        <div><dt>Price version</dt><dd id="price-version">—</dd></div>
      </dl>
      <p class="carbon"><strong>2× Carbon Removal</strong> <span class="badge proposal">Proposal</span> until the first public receipt.</p>
      <p><a href="/alexandria/open.json">Open transparency feed (open.json)</a></p>
    </section>

    <section class="section" aria-labelledby="models-title">
      <div class="section-heading">
        <div>
          <h2 id="models-title">Browse models</h2>
        </div>
        <button id="refresh-feeds" type="button" disabled>Refresh from GitHub</button>
      </div>
      <p id="feed-status" class="muted" role="status">Loading the bundled catalogs…</p>
      <noscript><p>Enable JavaScript to browse and filter model cards.</p></noscript>
      <div id="model-controls" hidden>
        <div class="filter-bar">
          <div id="tiers" class="choices" role="group" aria-label="Model tier"></div>
          <label class="search" for="model-search">Search models
            <input id="model-search" type="search" placeholder="Role, name, repo, or license" aria-controls="cards">
          </label>
        </div>
        <p id="results-count" class="muted" role="status"></p>
      </div>
      <div id="cards" class="model-grid"></div>
    </section>`

const benchmarks = `    <header class="hero">
      <h1>Alex-Bench</h1>
      <p class="intro">Alexandria uses three independent benchmarks to measure personal-agent skills, agentic output, and performance against industry models.</p>
    </header>

    <div class="benchmark-grid">
      <section class="preview" aria-labelledby="unfold-title">
        <h2 id="unfold-title">Unfold Bench</h2>
        <p><span class="badge proposal">Integrating — Alexandria submissions pending</span></p>
        <p>From the we unfold personal-agent project. Version 0.1.3 covers 19 skills across six domains, with 24 memory-decide dev tasks, 160 English and Brazilian Portuguese voice-expression cases, reflection R1–R7, emoUERJ emotion perception, and IFBench.</p>
        <p>77 scored reference runs are published in the MIT-licensed repository.</p>
        <a href="https://github.com/weunfold/unfold-bench">Unfold Bench on GitHub ↗</a>
      </section>
      <section class="preview" aria-labelledby="realism-pillar-title">
        <h2 id="realism-pillar-title">Realism Mark v2.0</h2>
        <p><span class="badge live">Live Measured Receipts</span></p>
        <p>Tests the visual quality, code, craft, and Turing scores of multi-agent output on Alexandria’s open inference stack. It also measures real-time frame rates.</p>
        <a href="#realism">View Alexandria’s measured runs ↓</a>
        <a href="https://realism.automagik.si">Realism Mark ↗</a>
      </section>
      <section class="preview" aria-labelledby="aa-title">
        <h2 id="aa-title">Artificial Analysis</h2>
        <p><span class="badge proposal">External Reference (As-Is) — Submissions pending</span></p>
        <p>Independent industry benchmarks for intelligence, coding, reasoning, and speed. Alexandria uses them as published to compare with proprietary APIs.</p>
        <a href="https://artificialanalysis.ai">Artificial Analysis ↗</a>
      </section>
    </div>

    <section id="realism" class="section" aria-labelledby="realism-title">
      <div class="section-heading">
        <div>
          <h2 id="realism-title">Realism Mark receipts</h2>
          <p id="ranking-summary">Loading the published Qwen4 inference-engine ranking…</p>
        </div>
        <button id="refresh-feeds" type="button" disabled>Refresh from GitHub</button>
      </div>
      <p id="feed-status" class="muted" role="status"></p>
      <p class="table-note">These runs used different GPUs and configurations. Peak decode measures aggregate throughput. A dash marks missing telemetry. The <a href="/alexandria/calculator/">calculator</a> reports separate RTX 5090 measurements.</p>
      <div class="table-scroll" tabindex="0" role="region" aria-label="Realism Mark results, scroll for more columns">
        <table class="ranking-table">
          <caption class="sr-only">Ranked Qwen4 inference-engine runs with all five scenes completed</caption>
          <thead><tr>
            <th scope="col">Rank / model</th><th scope="col">Engine / version</th><th scope="col">GPU</th><th scope="col">Weights / KV</th>
            <th scope="col">Score / 10,000</th><th scope="col">Score breakdown</th><th scope="col">Peak decode tok/s</th><th scope="col">Wh / 1M out</th><th scope="col">Score per Wh / 1M</th>
          </tr></thead>
          <tbody id="ranking-rows"></tbody>
        </table>
      </div>
      <p class="table-links"><a href="/alexandria/data/engine-quality-ranking.json">Raw Realism Mark receipts</a></p>
    </section>

    <section class="section" aria-labelledby="speed-title">
      <div class="section-heading">
        <div>
          <h2 id="speed-title">Mandatory <code>speed_sla</code> Hardware Gate</h2>
          <p>A challenger must meet its role’s stream speed, time to first token, and energy limits on the actual serving hardware, and pass deterministic health checks. These are the live model-card receipts.</p>
        </div>
      </div>
      <div class="table-scroll" tabindex="0" role="region" aria-label="Hardware gate receipts, scroll for more columns">
        <table class="speed-table">
          <caption class="sr-only">Live measured hardware gate receipts by role</caption>
          <thead><tr><th scope="col">Role</th><th scope="col">Verdict</th><th scope="col">Prompts passed</th><th scope="col">Median decode</th><th scope="col">WAN TTFT p95</th></tr></thead>
          <tbody id="speed-rows"></tbody>
        </table>
      </div>
      <p class="table-links"><a href="/alexandria/data/model-cards.json">Raw model-card receipts</a> · <a href="#refresh-feeds">Refresh benchmark and hardware receipts</a></p>
    </section>`

const calculator = `    <header class="hero">
      <h1>GPU Rent-vs-Buy Calculator</h1>
      <p class="intro">Start with the RTX 5090. Compare replaceable API spend, GPU rental, and local ownership on the same workload and duty cycle.</p>
    </header>
    <p id="calculator-status" class="muted" role="status">Loading measured GPU configurations…</p>
    <noscript><p>Enable JavaScript to calculate GPU costs.</p></noscript>
    <div id="calculator-content" hidden>
      <section class="spotlight" aria-labelledby="reference-title">
        <div>
          <p class="eyebrow">Reference GPU</p>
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

const open = `    <header class="hero">
      <h1>Open Books</h1>
      <p class="intro">See how Alexandria prices inference, shares savings, and reports its commitments under the Open Intelligence Charter.</p>
    </header>
    <p id="open-status" class="muted" role="status">Loading the transparency feed…</p>

    <section class="section" aria-labelledby="economics-title">
      <div class="section-heading"><h2 id="economics-title">Fair Economics</h2></div>
      <dl id="open-economics" class="ledger-grid"></dl>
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
        <li><a href="/alexandria/data/gpu-economics.json">GPU economics</a></li>
        <li><a href="/alexandria/data/engine-quality-ranking.json">Realism Mark ranking</a></li>
        <li><a href="https://github.com/automagik-si/alexandria">Alexandria on GitHub ↗</a></li>
      </ul>
    </section>`

const pages = [
  { file: '', id: 'home', nav: 'Overview', title: 'Alexandria', description: 'Open Intelligence model cards and measured GPU economics.', body: home },
  { file: 'models/', id: 'models', nav: 'Models', title: 'Model Cards', description: 'Open Intelligence model weights, licenses, prices, and live receipts.', body: models },
  { file: 'benchmarks/', id: 'benchmarks', nav: 'Alex-Bench', title: 'Alex-Bench', description: 'Open Intelligence benchmarks from Unfold Bench, Realism Mark, and Artificial Analysis.', body: benchmarks },
  { file: 'calculator/', id: 'calculator', nav: 'Calculator', title: 'GPU Rent-vs-Buy Calculator', description: 'Open Intelligence GPU rent, buy, and payback estimates starting with the RTX 5090.', body: calculator },
  { file: 'open/', id: 'open', nav: 'Open Books', title: 'Open Books', description: 'Open Intelligence pricing, the Commons, and Charter commitments.', body: open },
]

export const alexandriaDiscovery = [
  ...pages.map(({ file, title, description }) => [base + file, file ? `Alexandria ${title}` : title, description]),
  [`${base}open.json`, 'Alexandria open.json', 'Machine-readable Open Intelligence transparency feed for Fair Economics, open-weight provenance, and Charter commitments.'],
]

export function alexandriaPages(weUnfold) {
  return pages.map(({ file, id, title, description, body }) => [
    `alexandria/${file}index.html`,
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${id === 'home' ? 'Alexandria | Open Intelligence' : `${title} | Alexandria`}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="https://automagik.si${base}${file}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/alexandria/alexandria.css">
  <script type="module" src="/alexandria/alexandria.js"></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="wrap header-inner">
      <div class="brand-group">
        <a class="brand" href="/" aria-label="Automagik home">
          <img src="/assets/brand/automagik-lockup-three-colours-ink-header.svg" alt="Automagik" width="192" height="31">
        </a>
        <a class="site-name" href="/alexandria/">Alexandria</a>
      </div>
      <nav aria-label="Alexandria">
${pages.map(page => `        <a href="${base}${page.file}"${page.id === id ? ' aria-current="page"' : ''}>${page.nav}</a>`).join('\n')}
      </nav>
    </div>
  </header>

  <main id="main" class="wrap" data-alex-page="${id}">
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
  ])
}

import { readFileSync } from 'node:fs'

const base = '/alexandria/'
const tag = readFileSync(new URL('../assets/brand/open-intelligence/open-intelligence-tag.svg', import.meta.url), 'utf8').trim()

const home = `    <header class="hero hero-sanctuary">
      <figure class="hero-canvas">
        <img
          class="hero-artwork"
          src="/alexandria/assets/alexandria-library-hero.webp"
          srcset="/alexandria/assets/alexandria-library-hero-960.webp 960w, /alexandria/assets/alexandria-library-hero.webp 1376w"
          sizes="(max-width: 960px) 100vw, 1280px"
          width="1376"
          height="768"
          fetchpriority="high"
          alt="Sunlit colonnade of the Great Library of Alexandria with cedar scroll shelves, stone mosaics, golden and lapis astrolabe arcs rising above a marble reading table, and the Mediterranean Sea with the Pharos lighthouse in the distance."
        >
      </figure>
      <div class="hero-panel">
        <p class="hero-epigraph" lang="el">ΑΛΕΞΑΝΔΡΕΙΑ · ΒΙΒΛΙΟΘΗΚΗ ΑΝΟΙΚΤΗΣ ΝΟΗΣΗΣ</p>
        <h1>Alexandria</h1>
        <hr class="hero-rule" aria-hidden="true">
        <p class="intro">Open Intelligence — open-weight models, three honest benchmarks, and real RTX 5090 hardware economics.</p>
        <div class="hero-actions">
          <a class="button primary" href="/alexandria/models/">Browse 25 Models</a>
          <a class="button vellum" href="/alexandria/benchmarks/">Explore Alex-Bench</a>
          <a class="button vellum" href="/alexandria/calculator/">RTX 5090 Calculator</a>
        </div>
      </div>
    </header>

    <section class="highlights plinth" aria-labelledby="highlights-title">
      <div class="plinth-head">
        <p class="eyebrow">Catalog &amp; Benchmark Plinth</p>
        <h2 id="highlights-title">Verified catalog receipts</h2>
      </div>
      <p id="home-status" class="muted" role="status">Loading the bundled receipts…</p>
      <dl id="highlights" class="highlight-grid"></dl>
    </section>

    <section id="knowledge-areas" class="section knowledge-section" aria-labelledby="knowledge-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΕΠΙΣΤΗΜΗ</span> · Scrolls of the Mouseion</p>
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
          <p class="eyebrow"><span lang="el">ΠΙΝΑΚΕΣ</span> · Four Chambers of the Library</p>
          <h2 id="directory-title">Explore Alexandria</h2>
        </div>
      </div>
      <div class="preview-grid">
        <article class="preview">
          <p class="card-index" lang="el">Α · ΠΙΝΑΚΕΣ</p>
          <h3>Model Cards</h3>
          <p>See the open weights, licenses, and measured receipts behind each role.</p>
          <ul id="verified-preview" class="role-list" aria-label="Live verified roles"></ul>
          <a href="/alexandria/models/">View all 25 roles →</a>
        </article>
        <article class="preview">
          <p class="card-index" lang="el">Β · ΜΟΥΣΕΙΟΝ</p>
          <h3>Alex-Bench</h3>
          <p>Unfold Bench tests personal agents, Realism Mark measures agentic output, and Artificial Analysis provides an independent industry comparison.</p>
          <p id="benchmark-preview"></p>
          <a href="/alexandria/benchmarks/">See the benchmarks →</a>
        </article>
        <article class="preview">
          <p class="card-index" lang="el">Γ · ΜΗΧΑΝΙΚΗ</p>
          <h3>RTX 5090 GPU Calculator</h3>
          <p id="calculator-preview">Compare rental and ownership costs using the measured 1× NVIDIA GeForce RTX 5090 32GB.</p>
          <p>Import a local <code>npx worthit workload</code> export in your browser.</p>
          <a href="/alexandria/calculator/">Run the calculator →</a>
        </article>
        <article class="preview">
          <p class="card-index" lang="el">Δ · ΦΑΡΟΣ</p>
          <h3>Open Books</h3>
          <p>Inspect pricing, the Commons contribution, and public receipts. The carbon removal proposal stays inactive until the first verified retirement receipt is published.</p>
          <div class="card-links"><a href="/alexandria/open/">Read the Open Books →</a><a href="/alexandria/open.json">Open transparency feed (open.json)</a></div>
        </article>
      </div>
    </section>`

const models = `    <header class="hero hero-monument">
      <p class="epigraph"><span lang="el">Α · ΠΙΝΑΚΕΣ</span> · Open Intelligence Model Cards</p>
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

const benchmarks = `    <header class="hero hero-monument bench-hero">
      <p class="epigraph"><span lang="el">Β · ΜΟΥΣΕΙΟΝ</span> · Open Artificial Analysis for Open-Weight Models</p>
      <h1>Alex-Bench</h1>
      <p class="intro">Live open-weight benchmarks for <strong>Qwen/Qwen4-35B-A3B</strong> across visual agent craft, bilingual personal agency, and intelligence quantization curves.</p>
      <p id="bench-fleet-subtitle" class="bench-subtitle">Reference GPU: 1× NVIDIA GeForce RTX 5090 32GB · Heterogeneous production fleet (RTX PRO 6000 · CMP 170HX · RTX 5090)</p>
    </header>
    <p id="benchmarks-status" class="load-alert" role="alert" hidden></p>

    <section class="scoreboard-plinth" aria-labelledby="scoreboard-title">
      <div class="scoreboard-head">
        <div>
          <p class="eyebrow">3-Pillar Live Scoreboard · Clean Full-Think Baseline</p>
          <h2 id="scoreboard-title">Alex-Bench at a Glance</h2>
        </div>
        <a class="scoreboard-drawer-link" href="#methodology-drawer">Methodology &amp; Open Receipts ↓</a>
      </div>
      <div id="composite-banner" class="composite-banner" aria-label="Alex-Bench live composite and reference GPU summary"></div>
      <div id="scoreboard-grid" class="scoreboard-grid">
        <article id="pillar-card-realism" class="score-card score-card-realism" aria-labelledby="realism-pillar-title">
          <div class="score-card-top">
            <p class="card-index">Pillar I · Agentic Craft</p>
            <span id="realism-pillar-status" class="badge proposal">Wave 3 Live</span>
          </div>
          <h3 id="realism-pillar-title">Realism Mark v2.0</h3>
          <p id="realism-judge-sublabel" class="score-sublabel">
            Clean Full-Think · Gemini 4 Neon Medium
          </p>
          <p id="realism-hero-score" class="score-hero">—</p>
          <p id="realism-hero-meta" class="score-meta">Loading Wave 3 arms…</p>
          <div class="card-links">
            <a href="#wave3-stacks">Wave 3 stacks ↓</a>
            <a href="https://realism.automagik.si" rel="noopener noreferrer">realism.automagik.si ↗</a>
          </div>
        </article>
        <article id="pillar-card-unfold" class="score-card score-card-unfold" aria-labelledby="unfold-title">
          <div class="score-card-top">
            <p class="card-index">Pillar II · Personal Agency (MIT)</p>
            <span id="unfold-pillar-status" class="badge live">Live verified</span>
          </div>
          <h3 id="unfold-title">Unfold Bench</h3>
          <p class="score-sublabel">Bilingual EN + PT-BR · Voice &amp; Memory</p>
          <p id="unfold-hero-score" class="score-hero">—</p>
          <p id="unfold-hero-meta" class="score-meta">Loading Unfold Bench receipts…</p>
          <div class="card-links">
            <a href="#thinking-comparator">Thinking comparator ↓</a>
            <a href="https://weunfold.github.io/" rel="noopener noreferrer">weunfold.github.io ↗</a>
          </div>
        </article>
        <article id="pillar-card-aa" class="score-card score-card-aa" aria-labelledby="aa-title">
          <div class="score-card-top">
            <p class="card-index">Pillar III · General Intelligence</p>
            <span id="aa-pillar-status" class="badge live">Live verified</span>
          </div>
          <h3 id="aa-title">Artificial Analysis</h3>
          <p class="score-sublabel">AA Index v5.0.2 + Open AA-Mirror</p>
          <p id="aa-hero-score" class="score-hero">—</p>
          <p id="aa-hero-meta" class="score-meta">Loading AA &amp; AIME 2025 receipts…</p>
          <div class="card-links">
            <a href="#aa-section">AA &amp; Quant curve ↓</a>
            <a href="https://artificialanalysis.ai/" rel="noopener noreferrer">artificialanalysis.ai ↗</a>
          </div>
        </article>
      </div>
    </section>

    <section id="pareto-section" class="section pareto-section" aria-labelledby="pareto-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΠΑΡΕΤΟ</span> · Quality vs. Speed &amp; Economics Frontier</p>
          <h2 id="pareto-title">Inference Pareto Frontier</h2>
          <p id="pareto-subtitle">
            Explore live clean Full-Think Wave 3 stacks scored by Gemini 4 Neon Medium.
            Compare effective throughput, real-time WebGL FPS, and hourly cloud rent against craft
            quality.
          </p>
        </div>
      </div>
      <div class="pareto-controls">
        <div class="control-group">
          <span class="control-label" id="pareto-xaxis-label">X-Axis Metric</span>
          <div id="pareto-xaxis" class="choices" role="group" aria-labelledby="pareto-xaxis-label"></div>
        </div>
        <div class="control-group">
          <span class="control-label" id="pareto-fleet-label">Fleet / GPU</span>
          <div id="pareto-fleet" class="choices" role="group" aria-labelledby="pareto-fleet-label"></div>
        </div>
        <div class="control-group">
          <span class="control-label" id="pareto-quant-label">Quantization</span>
          <div id="pareto-quant" class="choices" role="group" aria-labelledby="pareto-quant-label"></div>
        </div>
      </div>
      <div class="pareto-stage">
        <div id="pareto-chart-host" class="pareto-chart-host"></div>
        <ul class="pareto-legend" aria-label="Pareto chart legend">
          <li><span class="pareto-swatch pareto-swatch-frontier" aria-hidden="true"></span>Pareto frontier curve</li>
          <li><span class="pareto-swatch pareto-swatch-5090" aria-hidden="true"></span>1× RTX 5090 32GB Reference</li>
          <li><span class="pareto-swatch pareto-swatch-optimal" aria-hidden="true"></span>Frontier stack</li>
          <li><span class="pareto-swatch pareto-swatch-fleet" aria-hidden="true"></span>Wave 3 fleet stack</li>
        </ul>
      </div>
      <div id="pareto-readout" class="pareto-readout" aria-live="polite" aria-label="Selected stack details"></div>
    </section>

    <section id="thinking-comparator" class="section comparator-section" aria-labelledby="comparator-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΛΟΓΟΣ</span> · Unfold Bench Voice Expression</p>
          <h2 id="comparator-title">Thinking ON vs. Thinking OFF &amp; Quantization</h2>
          <p id="comparator-subtitle">Loading verified bilingual EN + PT-BR voice expression arms…</p>
        </div>
      </div>
      <div id="thinking-filters" class="choices comparator-filters" role="group" aria-label="Filter quantization and thinking arms"></div>
      <ul id="thinking-legend" class="ka-legend" aria-label="Thinking comparator legend"></ul>
      <div id="thinking-bars" class="thinking-grid"></div>
      <dl id="unfold-verified-strip" class="unfold-strip"></dl>
    </section>

    <section id="wave3-stacks" class="section" aria-labelledby="realism-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΤΕΧΝΗ</span> · Clean Full-Think Baseline</p>
          <h2 id="realism-title">Wave 3 Realism Mark Stacks</h2>
          <p id="ranking-summary">Loading clean Wave 3 Realism Mark stacks…</p>
        </div>
        <a class="button" href="https://realism.automagik.si" rel="noopener noreferrer">Inspect live runs on realism.automagik.si ↗</a>
      </div>
      <div id="wave3-grid" class="wave3-grid"></div>
    </section>

    <section id="aa-section" class="section" aria-labelledby="aa-section-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΝΟΥΣ</span> · General Intelligence &amp; Quantization Curve</p>
          <h2 id="aa-section-title">Artificial Analysis v5.0.2 &amp; Open AA-Mirror</h2>
          <p>Official Artificial Analysis Intelligence Index snapshot paired with Alexandria’s reproducible Open AA-Mirror quantization measurements.</p>
        </div>
      </div>
      <div class="aa-split">
        <article id="aa-index-card" class="aa-panel" aria-labelledby="aa-index-heading"></article>
        <article id="aa-mirror-card" class="aa-panel" aria-labelledby="aa-mirror-heading"></article>
      </div>
      <article id="creator-fidelity-strip" class="creator-fidelity" aria-labelledby="creator-fidelity-heading"></article>
    </section>

    <section id="quant-curve-section" class="section quant-curve-section" aria-labelledby="quant-curve-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΚΛΙΜΑΞ</span> · Open AA-Mirror Quantization Curve</p>
          <h2 id="quant-curve-title">Weight &amp; KV Precision Fidelity Curve</h2>
          <p id="quant-curve-subtitle">Empirical weight and KV-cache quantization curves audited directly against creator benchmarks and bound by SHA-256 sovereign archive digests.</p>
        </div>
      </div>
      <div id="quant-findings" class="quant-findings"></div>
      <div id="quant-suite-tabs" class="choices quant-suite-tabs" role="group" aria-label="Select quantization benchmark suite"></div>
      <div id="quant-suite-panel" class="quant-suite-panel"></div>
      <div id="sovereign-archive-receipt" class="sovereign-archive" aria-label="Sovereign archive cryptographic receipt"></div>
    </section>

    <section id="knowledge-areas" class="section knowledge-section" aria-labelledby="bench-knowledge-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΕΠΙΣΤΗΜΗ</span> · Interactive Discipline Ledger</p>
          <h2 id="bench-knowledge-title">Knowledge Areas We Evolved — Alexandria vs. Frontier</h2>
          <p>Compare base open-weight starting points, Alexandria’s specialized evolution targets, and closed frontier baselines across eight core disciplines.</p>
        </div>
      </div>
      <div id="knowledge-areas-bench"></div>
    </section>

    <section id="speed-section" class="section" aria-labelledby="speed-title">
      <div class="section-heading">
        <div>
          <p class="eyebrow"><span lang="el">ΜΗΧΑΝΙΚΗ</span> · Production Serving Gate</p>
          <h2 id="speed-title">Verified <code>speed_sla</code> Hardware Gate</h2>
          <p>Serving roles passing stream speed, WAN time to first token, energy limits, and deterministic health checks on live serving hardware.</p>
        </div>
      </div>
      <div class="table-scroll" tabindex="0" role="region" aria-label="Passing hardware gate receipts, scroll for more columns">
        <table class="speed-table">
          <caption class="sr-only">Passing measured hardware gate receipts by role</caption>
          <thead><tr><th scope="col">Role</th><th scope="col">Verdict</th><th scope="col">Prompts passed</th><th scope="col">Median decode</th><th scope="col">WAN TTFT p95</th></tr></thead>
          <tbody id="speed-rows"></tbody>
        </table>
      </div>
      <p id="speed-tuning-note" class="table-links"></p>
    </section>

    <section class="section drawer-section" aria-label="Methodology and open receipts">
      <details id="methodology-drawer" class="methodology-drawer">
        <summary>Methodology, Policy Contract &amp; Open Receipts</summary>
        <div class="methodology-body">
          <div class="methodology-actions">
            <button id="refresh-feeds" type="button" disabled>Refresh from GitHub</button>
            <p id="feed-status" class="muted" role="status"></p>
          </div>
          <dl id="alex-bench-policy" class="policy-grid"></dl>
          <div id="reference-5090-callout" class="reference-callout" aria-label="RTX 5090 reference benchmark policy and stack"></div>
          <div id="tuning-diagnostics" class="tuning-diagnostics"></div>
          <div class="methodology-feeds">
            <h3>Raw Canonical Feeds</h3>
            <ul class="data-links">
              <li><a href="/alexandria/data/alex-bench.json">alex-bench.json</a></li>
              <li><a href="/alexandria/data/engine-quality-ranking.json">engine-quality-ranking.json</a></li>
              <li><a href="/alexandria/data/model-cards.json">model-cards.json</a></li>
              <li><a href="/alexandria/open.json">open.json</a></li>
            </ul>
          </div>
        </div>
      </details>
    </section>`

const calculator = `    <header class="hero hero-monument">
      <p class="epigraph"><span lang="el">Γ · ΜΗΧΑΝΙΚΗ</span> · RTX 5090 Hardware Economics</p>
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

const open = `    <header class="hero hero-monument">
      <p class="epigraph"><span lang="el">Δ · ΦΑΡΟΣ</span> · Open Books &amp; Charter Honesty</p>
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
        <li><a href="/alexandria/data/alex-bench.json">Alex-Bench ledger</a></li>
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

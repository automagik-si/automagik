import { isAlexBench, loadAlexBench } from './catalogs.js?v=cf5db0cf'
import { byId } from './dom.js?v=cf5db0cf'
import { mountRefresh } from './refresh.js?v=cf5db0cf'

const SVG_NS = 'http://www.w3.org/2000/svg'

function clear(node) {
  node?.replaceChildren()
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'className') node.className = String(v)
    else if (k === 'textContent') node.textContent = String(v)
    else if (k === 'type' || k === 'title' || k === 'value') node[k] = String(v)
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const child of children || []) {
    if (child === null || child === undefined || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    node.setAttribute(k, String(v))
  }
  for (const child of children || []) {
    if (child === null || child === undefined || child === false) continue
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  return node
}

const LANG_KEY = 'alexandria-tour-lang'
const CHAT_API_URL = '/api/alexandria/chat'
const SPEECH_API_URL = '/api/alexandria/speech'
const BENCH_CHAT_MODEL = 'alex-eco'

const EXPR_INDEX = { calm: 0, pleased: 1, delighted: 2, focused: 3, curious: 4, asleep: 5, sad: 6 }

const COLORS = {
  alex: 'var(--gold)',
  opus: 'var(--rubric)',
  sonnet: 'var(--bronze)',
  sol: 'var(--olive)',
  hydrogen: 'var(--lapis)',
  deepseek: 'var(--holo-cyan)',
  qwen: 'var(--text-faint)',
  other: 'var(--holo-violet)',
}

const STOP_DEFS = [
  { id: 'frontier', num: '01', arc: 'gold', icon: 'compass' },
  { id: 'task-econ', num: '02', arc: 'olive', icon: 'clock' },
  { id: 'tasks', num: '03', arc: 'lapis', icon: 'target' },
  { id: 'silicon', num: '04', arc: 'violet', icon: 'chip' },
  { id: 'energy', num: '05', arc: 'cyan', icon: 'bolt' },
  { id: 'evolution', num: '06', arc: 'olive', icon: 'trend' },
]

const TOUR_SCRIPTS = {
  en: {
    frontier: 'I cost about three cents per million blended tokens. Opus 5.5 costs 275 times as much, and Qwen 4 35B-A3B costs 4.6 times as much. My self-evaluated intelligence index is 24.75.',
    'task-econ': 'I estimate twelve cents and eight and a half minutes per full task. Frontier cloud models took 15 to 36 minutes and cost 3.16 to 6.44 dollars. My full run is pending.',
    tasks: 'I scored 77.7% on strict IFBench 300 rules, 96.7% on AIME (29 of 30), 94.5% ENEM, 91% BLUEX, 58.5% OAB (50% to pass), and 96.5% ASSIN 2. I recalled everything through 234,000 tokens. My 66-task Terminal-Bench 4.1 run continues.',
    silicon: 'At 239,000 tokens I reuse 99.3% of the prefix. A step stays at 0.046 cents, 169 times cheaper than cloud. My warm first token takes 0.34–0.58 seconds. I reach 65.1% silicon efficiency, leaving 34.9% headroom.',
    energy: 'I use 16.6 watt-hours at the wall per million output tokens, one eighteenth of the cloud’s roughly 300. That’s 30 milliliters of water, 1.9 of fuel, or 1.1 phone charges. My 500-token eco reply takes 30 joules, about 1.5 seconds of human thought.',
    evolution: (date, gains) => gains
      ? `In my verified results for ${date}, I gained ${gains}. You can trace each score back through the daily receipts to see when it moved.`
      : `My verified results for ${date} are in. The daily receipts track each score over time so you can see when it last moved.`,
    pending: 'I’ll show how my scores change as verified results arrive. The daily receipts record each benchmark so you can compare one run with the next.',
  },
  'pt-BR': {
    frontier: 'Custo uns três centavos de dólar por milhão de tokens combinados. O Opus 5.5 custa 275 vezes mais e o Qwen 4 35B-A3B, 4,6 vezes. Meu índice de inteligência autoavaliado é 24,75.',
    'task-econ': 'Estimo doze centavos de dólar e 8,5 minutos por tarefa completa. Modelos de ponta na nuvem levaram 15 a 36 minutos e custaram 3,16 a 6,44 dólares. Falta minha rodada completa.',
    tasks: 'Tirei 77,7% nas regras estritas do IFBench 300, 96,7% no AIME (29 de 30), ENEM 94,5%, BLUEX 91%, OAB 58,5% (corte de 50%) e ASSIN 2 96,5%. Lembrei de tudo até 234 mil tokens. Sigo nas 66 tarefas do Terminal-Bench 4.1.',
    silicon: 'Em 239 mil tokens, reaproveito 99,3% do prefixo. Cada passo fica em 0,046 centavo de dólar, 169 vezes menos que na nuvem. Meu primeiro token com cache leva 0,34–0,58 segundo. Atingo 65,1% de eficiência do silício, com 34,9% de folga.',
    energy: 'Gasto 16,6 watts-hora na tomada por milhão de tokens gerados, 18 vezes menos que os cerca de 300 da nuvem. São 30 mililitros de água, 1,9 de combustível ou 1,1 carga de celular. Em modo eco, 500 tokens são 30 joules, cerca de 1,5 segundo pensando.',
    evolution: (date, gains) => gains
      ? `Nos meus resultados verificados de ${date}, ganhei ${gains}. Dá para ver quando cada nota mudou consultando o histórico diário de resultados.`
      : `Meus resultados verificados de ${date} já saíram. O histórico diário acompanha cada nota para você ver como ela mudou ao longo dos testes.`,
    pending: 'Eu mostro como minhas notas mudam à medida que chegam resultados verificados. O histórico diário registra cada teste para você comparar uma rodada com a seguinte.',
  },
  es: {
    frontier: 'Cuesto unos tres centavos de dólar por millón de tokens combinados. Opus 5.5 cuesta 275 veces más y Qwen 4 35B-A3B, 4,6 veces. Mi índice de inteligencia autoevaluado es 24,75.',
    'task-econ': 'Estimo doce centavos de dólar y 8,5 minutos por tarea completa. Los modelos punteros en la nube tardaron de 15 a 36 minutos y costaron de 3,16 a 6,44 dólares. Falta mi prueba completa.',
    tasks: 'Logré 77,7% en reglas estrictas de IFBench 300, 96,7% en AIME (29 de 30), ENEM 94,5%, BLUEX 91%, OAB 58,5% (se aprueba con 50%) y ASSIN 2 96,5%. Recordé todo hasta 234.000 tokens. Sigo con 66 tareas de Terminal-Bench 4.1.',
    silicon: 'A los 239.000 tokens reutilizo el 99,3% del prefijo. Cada paso sigue en 0,046 centavos de dólar, 169 veces menos que la nube. Mi primer token con caché tarda 0,34–0,58 segundos. Alcanzo el 65,1% de eficiencia del silicio, con un 34,9% de margen.',
    energy: 'Uso 16,6 vatios hora en el enchufe por millón de tokens generados, 18 veces menos que los aproximadamente 300 de la nube. Equivale a 30 mililitros de agua, 1,9 de combustible o 1,1 cargas de móvil. En modo eco, 500 tokens son 30 julios, unos 1,5 segundos de actividad cerebral.',
    evolution: (date, gains) => gains
      ? `En mis resultados verificados del ${date}, gané ${gains}. En el historial diario puedes seguir cada puntuación para saber en qué fecha cambió.`
      : `Ya están disponibles mis resultados verificados del ${date}. El historial diario recoge cada puntuación para que puedas ver cómo ha cambiado de una prueba a otra.`,
    pending: 'Te muestro cómo cambian mis puntuaciones a medida que se verifican los resultados. En el historial diario puedes comparar cada prueba con la del día anterior.',
  },
}

const SPEECH_TERMS = {
  'en-US': ['2.91 US cents', 'per million tokens', 'watt-hours per million tokens', 'tokens per second', 'Artificial Analysis'],
  'pt-BR': ['2,91 centavos de dólar', 'por milhão de tokens', 'watts-hora por milhão de tokens', 'tokens por segundo', 'Artificial Analysis'],
  'es-ES': ['2,91 centavos de dólar', 'por millón de tokens', 'vatios hora por millón de tokens', 'tokens por segundo', 'Artificial Analysis'],
}

function normalizeForSpeech(text, locale) {
  const [price, million, energy, speed, index] = SPEECH_TERMS[locale] ?? SPEECH_TERMS['en-US']
  return String(text ?? '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[-*+]\s+|>+\s*|#{1,6}\s+)/gm, '')
    .replace(/<\/?[a-z][^>]*>|[`*_#~]/gi, '')
    .replace(/(?:US\s*)?\$0[.,]0291\b(?:\s*\/\s*1M\b)?/gi, match => match.includes('/') ? `${price} ${million}` : price)
    .replace(/\bWh\s*\/\s*1M\b/gi, energy)
    .replace(/\btok\s*\/\s*s\b/gi, speed)
    .replace(/\bAA\b/g, index)
    .replace(/[\u3400-\u9FFF\uF900-\uFAFF\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const I18N = {
  en: {
    day: 'Day',
    night: 'Night',
    heroTitlePre: 'Meet Alex,',
    heroTitleAccent: 'in real numbers.',
    heroLead: 'What it costs, what it burns, and what it gets right — walked through live by Alex himself.',
    heroHint: 'Live · Interactive',
    heroPlay: 'Play Alex’s guided tour',
    heroScroll: 'or scroll to explore ↓',
    heroPulsePrefix: 'Alex got smarter',
    heroPulseSteady: 'Latest signed receipts',
    heroPulseLive: 'Live feed',
    heroWakeDefault: 'Hey! Tap me or scroll down — I’ll walk you through my latest signed benchmark receipts live.',
    heroWakeGains: (gainsStr, dateLbl) => `Hey! In my ${dateLbl} receipts I gained ${gainsStr}. Tap me or scroll down — I’ll walk you through the numbers live.`,
    heroWakeSteady: (dateLbl) => `Hey! My ${dateLbl} signed benchmark receipts are live and verified. Tap me or scroll down — I’ll walk you through them.`,
    sidebarKicker: 'Tour stops',
    autoTour: 'Auto-tour',
    pauseTour: 'Pause tour',
    stops: ['Frontier', 'Task Cost', 'Real Skills', 'Silicon', 'Energy', 'Daily Growth'],
    ctxSnippets: {
      frontier: '$0.03 vs $8/1M blended',
      'task-econ': '~$0.12 & ~8.5m est. per task',
      tasks: '96.7% math · 94.5% ENEM · TB4.1 live',
      silicon: '65.1% roofline · 99.3% cache · 169× cheaper',
      energy: '16.6 Wh wall · 30 mL water · 1.9 mL fuel',
      evolution: '+8.3 strict rules · +8.5 ENEM',
    },
    scenes: {
      frontier: {
        eyebrow: '01 · Efficiency frontier',
        h2Pre: 'Frontier intelligence vs. ',
        h2Accent: 'what you pay',
        sub: 'Top-left wins: higher general intelligence for less money per million tokens. Hover or tap any model to compare directly against Alex.',
        xLabel: 'Blended price per 1M tokens (USD, log scale — left is cheaper)',
        corner: 'CHEAPER',
      },
      'task-econ': {
        eyebrow: '02 · Real task economics',
        h2Pre: 'What finishing a job costs — and ',
        h2Accent: 'how long you wait',
        sub: 'Token prices hide rambling. Frontier points are measured Artificial Analysis task totals; Alex is estimated from measured speed and pricing pending full AA run.',
        subTitles: ['Total cost per task (USD)', 'Time to finish a task (minutes)'],
        subNotes: ['Left is cheaper · log scale', 'Left is faster · linear scale'],
        corners: ['CHEAPER', 'FASTER'],
      },
      tasks: {
        eyebrow: '03 · Real-world skills',
        h2Pre: 'What Alex is actually good at — ',
        h2Accent: 'test it live',
        sub: 'No vanity metrics. Plain human tasks, clean visual comparisons, and a live Try me button that runs a real random test on Alex right now.',
      },
      silicon: {
        eyebrow: '04 · Silicon & long sessions',
        h2Pre: 'Turn 100 costs the same as ',
        h2Accent: 'turn 1',
        sub: 'Cloud APIs re-bill your growing chat history every turn. Our prefix cache reuses 99.3% of your session on dedicated silicon, keeping cost flat even at 239,000 tokens.',
        cloudLbl: 'Cloud API · $0.0772 / step',
        alexLbl: 'Alex · $0.00046 / step (169× cheaper)',
        axisLbl: 'Conversation length (tokens) · 99.3% cache reuse · 0.34–0.58s first token',
        kpis: ['cheaper at 239K tokens', 'time to first token', 'peak solo decode speed'],
      },
      energy: {
        eyebrow: '05 · Energy & physical footprint',
        h2Pre: 'Ten novels on ',
        h2Accent: 'half a teaspoon',
        sub: 'One million output tokens (~10 novels or 2,000 long answers) burns 16.6 Wh at the wall (14.45 Wh batched GPU floor × 1.15 PUE). Here is what that looks like in things people actually know:',
        barTitle: 'Wall-plug electricity per 1M output tokens (left is cleaner)',
        gridFoot: 'Brazil hydro-heavy grid (90 gCO2e/kWh): 1.5 g CO2e per 1M tokens — less than boiling half a cup of tea.',
        fp: [
          { tag: 'Cooling water · 1M tokens', em: '30 mL', rest: ' — two tablespoons', desc: 'One 500-token answer uses 0.015 mL — a third of a single drop of water.', vsL: 'Frontier cloud (~300 Wh): 540 mL bottle', vsR: '18× less water' },
          { tag: 'Gasoline equivalent · 1M tokens', em: '1.9 mL', rest: ' — half a teaspoon', desc: 'Ten full novels of output equals the fuel to drive an average car 22 meters.', vsL: 'Frontier cloud (~300 Wh): ~34 mL (~400 m)', vsR: '18× less fuel' },
          { tag: 'Phone battery · 1M tokens', em: '1.1', rest: ' smartphone charges', desc: 'One reply costs 0.05% of a phone battery and $0.00004 to serve.', vsL: 'Frontier cloud (~300 Wh): ~20 phone charges', vsR: '1.1 vs 20' },
          { tag: 'Human brain · 500-token eco reply', em: '~1.5 sec', rest: ' of human thought', desc: 'At the batched eco rate, 500 output tokens use about 30 joules. A human brain uses that much energy in about 1.5 seconds at 20 W.', vsL: 'Live energy shown on every reply', vsR: '~30 J / 500 tokens' },
        ],
      },
      evolution: {
        eyebrow: '06 · Live daily evolution',
        h2Pre: 'Did Alex improve ',
        h2Accent: 'today?',
        sub: 'Fetched live from signed benchmark feeds — each metric tracks its own day-to-day curve automatically (the only place earlier Alex scores appear).',
        todayYes: 'Yes — Alex improved on',
        todaySteady: 'Holding steady on',
        steady: 'Steady',
        since: 'since',
        updated: 'Live feed · updated',
        metrics: ['Follows exact rules', 'Portuguese (ENEM)', 'Writing clarity', 'Multi-step math', 'Energy / 1M (GPU matched)', 'Graduate science'],
      },
    },
    caps: [
      { title: 'Follows messy, exact rules', desc: 'Give it 8 strict formatting, word-count, and JSON constraints at once without slipping once.' },
      { title: 'Multi-step math without guessing', desc: 'Works through hard Olympiad and financial math step-by-step without dropping a sign halfway.' },
      { title: 'Natural Brazilian Portuguese & exams', desc: '94.5% on ENEM, 91.0% on BLUEX (FUVEST/UNICAMP), 58.5% on OAB (Bar exam approved >=50%), and 96.5% on ASSIN 2.' },
      { title: 'Hard science & technical depth', desc: 'Solves PhD-level physics, chemistry, and biology questions where quick web search fails.' },
      { title: 'Remembers a 3-hour work session', desc: 'Sends a real noisy 3-hour engineering session log to Alex and asks him to pull 3 buried decisions from hours 1–3.' },
      { title: 'Working alone in a terminal', desc: 'Live 66-task Terminal-Bench 4.1 Linux container sweep running now at 98.5%–99.2% Radix KV-cache hit. Official score publishes once 66/66 completes.' },
    ],
    sweepingLbl: 'Sweeping…',
    tryMe: 'Try me ▸',
    inputPlaceholder: 'Ask Alex anything…',
    tryTask: 'Try task',
    whisperIdle: 'Tap Alex or scroll to explore',
    whisperOn: (num, lbl) => `On ${num} ${lbl} · tap to talk`,
    whisperSpeaking: 'Speaking…',
    whisperThinking: 'Thinking…',
    brainUnit: 's brain',
    footerSummary: 'Signed receipts, methodology & voice attribution',
    localeApi: 'en-US',
  },
  'pt-BR': {
    day: 'Dia',
    night: 'Noite',
    heroTitlePre: 'Conheça o Alex,',
    heroTitleAccent: 'em números reais.',
    heroLead: 'Quanto custa, quanta energia gasta e o que ele acerta de verdade — explicado ao vivo pelo próprio Alex.',
    heroHint: 'Ao vivo · Interativo',
    heroPlay: 'Iniciar tour guiado do Alex',
    heroScroll: 'ou role para explorar ↓',
    heroPulsePrefix: 'Alex ficou mais inteligente',
    heroPulseSteady: 'Últimos recibos assinados',
    heroPulseLive: 'Ao vivo',
    heroWakeDefault: 'Oi! Toque em mim ou role para baixo — eu te mostro meus recibos de benchmark ao vivo.',
    heroWakeGains: (gainsStr, dateLbl) => `Oi! Nos recibos de ${dateLbl} eu ganhei ${gainsStr}. Toque em mim ou role para baixo — eu te mostro tudo ao vivo.`,
    heroWakeSteady: (dateLbl) => `Oi! Meus recibos assinados de ${dateLbl} estão no ar e verificados. Toque em mim ou role para baixo — eu te explico tudo.`,
    sidebarKicker: 'Paradas do tour',
    autoTour: 'Auto-tour',
    pauseTour: 'Pausar tour',
    stops: ['Fronteira', 'Custo real', 'Na prática', 'Silício', 'Energia', 'Evolução'],
    ctxSnippets: {
      frontier: '$0,03 vs $8/1M combinados',
      'task-econ': '~$0,12 e ~8,5 min est. por tarefa',
      tasks: '96,7% mat · 94,5% ENEM · TB4.1 ao vivo',
      silicon: '65,1% roofline · 99,3% cache · 169× mais barato',
      energy: '16,6 Wh tomada · 30 mL água · 1,9 mL combustível',
      evolution: '+8,3 regras estritas · +8,5 ENEM',
    },
    scenes: {
      frontier: {
        eyebrow: '01 · Fronteira de eficiência',
        h2Pre: 'Inteligência de fronteira vs. ',
        h2Accent: 'quanto você paga',
        sub: 'Canto superior esquerdo vence: mais inteligência geral pagando menos por milhão de tokens. Passe o mouse ou toque em qualquer modelo para comparar com o Alex.',
        xLabel: 'Preço combinado por 1M tokens (USD, escala log — esquerda é mais barato)',
        corner: 'MAIS BARATO',
      },
      'task-econ': {
        eyebrow: '02 · Economia por tarefa real',
        h2Pre: 'Quanto custa terminar um trabalho — e ',
        h2Accent: 'quanto você espera',
        sub: 'Preço por token esconde enrolação. Os pontos de fronteira são totais medidos pela Artificial Analysis; o Alex é estimado pela velocidade e preço medidos enquanto aguarda a rodada completa.',
        subTitles: ['Custo total por tarefa (USD)', 'Tempo para terminar uma tarefa (min)'],
        subNotes: ['Esquerda é mais barato · escala log', 'Esquerda é mais rápido · linear'],
        corners: ['MAIS BARATO', 'MAIS RÁPIDO'],
      },
      tasks: {
        eyebrow: '03 · Habilidades reais',
        h2Pre: 'No que o Alex realmente manda bem — ',
        h2Accent: 'teste ao vivo',
        sub: 'Sem métricas de vaidade. Tarefas humanas reais, comparações limpas e um botão Testar que roda uma questão real no Alex agora mesmo.',
      },
      silicon: {
        eyebrow: '04 · Silício e sessões longas',
        h2Pre: 'O turno 100 custa o mesmo que o ',
        h2Accent: 'turno 1',
        sub: 'APIs na nuvem recobram todo o histórico a cada turno. Nosso cache de prefixo reaproveita 99,3% da sessão em silício dedicado, mantendo o custo plano mesmo em 239 mil tokens.',
        cloudLbl: 'API na nuvem · $0,0772 / passo',
        alexLbl: 'Alex · $0,00046 / passo (169× mais barato)',
        axisLbl: 'Tamanho da conversa (tokens) · 99,3% cache · 0,34–0,58s até o 1º token',
        kpis: ['mais barato em 239K tokens', 'tempo até o 1º token', 'velocidade pico solo'],
      },
      energy: {
        eyebrow: '05 · Energia e pegada física',
        h2Pre: 'Dez romances com ',
        h2Accent: 'meia colher de chá',
        sub: 'Um milhão de tokens gerados (~10 romances ou 2.000 respostas longas) consome 16,6 Wh na tomada (14,45 Wh piso GPU em lote × PUE 1,15). Veja em coisas que todo mundo conhece:',
        barTitle: 'Eletricidade na tomada por 1M tokens gerados (esquerda é mais limpo)',
        gridFoot: 'Matriz hidrelétrica do Brasil (90 gCO2e/kWh): 1,5 g CO2e por 1M tokens — menos que ferver meia xícara de chá.',
        fp: [
          { tag: 'Água de resfriamento · 1M tokens', em: '30 mL', rest: ' — duas colheres de sopa', desc: 'Uma resposta de 500 tokens usa 0,015 mL — um terço de uma única gota d’água.', vsL: 'Nuvem fronteira (~300 Wh): garrafa de 540 mL', vsR: '18× menos água' },
          { tag: 'Equivalente em gasolina · 1M tokens', em: '1,9 mL', rest: ' — meia colher de chá', desc: 'Dez romances inteiros equivalem ao combustível para dirigir um carro por 22 metros.', vsL: 'Nuvem fronteira (~300 Wh): ~34 mL (~400 m)', vsR: '18× menos combustível' },
          { tag: 'Bateria de celular · 1M tokens', em: '1,1', rest: ' carga de smartphone', desc: 'Uma resposta custa 0,05% de bateria e US$ 0,00004 para servir.', vsL: 'Nuvem fronteira (~300 Wh): ~20 cargas', vsR: '1,1 vs 20' },
          { tag: 'Cérebro humano · resposta eco de 500 tokens', em: '~1,5 s', rest: ' de pensamento humano', desc: 'No modo eco em lote, 500 tokens gerados consomem cerca de 30 joules. A 20 W, o cérebro humano gasta essa energia em cerca de 1,5 segundo.', vsL: 'Consumo mostrado ao vivo em cada resposta', vsR: '~30 J / 500 tokens' },
        ],
      },
      evolution: {
        eyebrow: '06 · Evolução diária ao vivo',
        h2Pre: 'O Alex melhorou ',
        h2Accent: 'hoje?',
        sub: 'Buscado ao vivo de recibos assinados — cada métrica acompanha sua própria curva dia a dia automaticamente (o único lugar onde versões anteriores aparecem).',
        todayYes: 'Sim — o Alex evoluiu em',
        todaySteady: 'Estável nos recibos de',
        steady: 'Estável',
        since: 'desde',
        updated: 'Ao vivo · atualizado',
        metrics: ['Segue regras estritas', 'Português (ENEM)', 'Clareza de texto', 'Matemática multi-etapas', 'Energia / 1M (GPU pareada)', 'Ciência avançada'],
      },
    },
    caps: [
      { title: 'Segue regras exatas sem deslizar', desc: 'Passe 8 restrições rígidas de formato, contagem de palavras e JSON juntas sem errar uma.' },
      { title: 'Matemática complexa passo a passo', desc: 'Resolve questões difíceis de olimpíada e finanças sem chutar nem perder um sinal no meio.' },
      { title: 'Português brasileiro natural e provas', desc: '94,5% no ENEM, 91,0% no BLUEX (FUVEST/UNICAMP), 58,5% na OAB (aprovado >=50%) e 96,5% no ASSIN 2.' },
      { title: 'Ciência pesada e profundidade técnica', desc: 'Resolve física, química e biologia nível doutorado onde busca rápida na web falha.' },
      { title: 'Lembra de uma sessão de 3 horas', desc: 'Envia um log real ruidoso de 3 horas de engenharia ao Alex e pede 3 decisões enterradas nas horas 1–3.' },
      { title: 'Trabalhando sozinho no terminal', desc: 'Rodada completa de 66 tarefas no Terminal-Bench 4.1 em containers Linux em andamento com 98,5%–99,2% de cache Radix. Nota oficial entra ao concluir 66/66.' },
    ],
    sweepingLbl: 'Em curso…',
    tryMe: 'Testar ▸',
    inputPlaceholder: 'Pergunte qualquer coisa ao Alex…',
    tryTask: 'Testar tarefa',
    whisperIdle: 'Toque no Alex ou role para explorar',
    whisperOn: (num, lbl) => `Em ${num} ${lbl} · toque para ouvir`,
    whisperSpeaking: 'Falando…',
    whisperThinking: 'Pensando…',
    brainUnit: 's cérebro',
    footerSummary: 'Recibos assinados, metodologia e atribuição de voz',
    localeApi: 'pt-BR',
  },
  es: {
    day: 'Día',
    night: 'Noche',
    heroTitlePre: 'Conoce a Alex,',
    heroTitleAccent: 'en números reales.',
    heroLead: 'Cuánto cuesta, cuánta energía consume y en qué acierta de verdad — explicado en vivo por el propio Alex.',
    heroHint: 'En vivo · Interactivo',
    heroPlay: 'Iniciar tour guiado de Alex',
    heroScroll: 'o desplázate para explorar ↓',
    heroPulsePrefix: 'Alex es más inteligente',
    heroPulseSteady: 'Últimos recibos firmados',
    heroPulseLive: 'En vivo',
    heroWakeDefault: '¡Hola! Tócame o desliza hacia abajo — te muestro mis últimos recibos verificados en vivo.',
    heroWakeGains: (gainsStr, dateLbl) => `¡Hola! En los recibos del ${dateLbl} subí ${gainsStr}. Tócame o desliza hacia abajo — te muestro todo en vivo.`,
    heroWakeSteady: (dateLbl) => `¡Hola! Mis recibos firmados del ${dateLbl} están verificados y en vivo. Tócame o desliza hacia abajo para explorarlos.`,
    sidebarKicker: 'Paradas del tour',
    autoTour: 'Auto-tour',
    pauseTour: 'Pausar tour',
    stops: ['Frontera', 'Costo real', 'Habilidades', 'Silicio', 'Energía', 'Evolución'],
    ctxSnippets: {
      frontier: '$0,03 vs $8/1M combinados',
      'task-econ': '~$0,12 y ~8,5 min est. por tarea',
      tasks: '96,7% mat · 94,5% ENEM · TB4.1 en curso',
      silicon: '65,1% roofline · 99,3% caché · 169× más barato',
      energy: '16,6 Wh pared · 30 mL agua · 1,9 mL combustible',
      evolution: '+8,3 reglas estrictas · +8,5 ENEM',
    },
    scenes: {
      frontier: {
        eyebrow: '01 · Frontera de eficiencia',
        h2Pre: 'Inteligencia de frontera vs. ',
        h2Accent: 'lo que pagas',
        sub: 'Arriba a la izquierda gana: más inteligencia general pagando menos por millón de tokens. Toca cualquier modelo para compararlo con Alex.',
        xLabel: 'Precio combinado por 1M tokens (USD, escala log — izquierda es más barato)',
        corner: 'MÁS BARATO',
      },
      'task-econ': {
        eyebrow: '02 · Economía por tarea real',
        h2Pre: 'Cuánto cuesta completar un trabajo — y ',
        h2Accent: 'cuánto esperas',
        sub: 'El precio por token oculta rodeos. Los puntos de frontera son totales medidos por Artificial Analysis; Alex es estimado desde velocidad y precio medidos pendiente de corrida completa.',
        subTitles: ['Costo total por tarea (USD)', 'Tiempo para completar una tarea (min)'],
        subNotes: ['Izquierda es más barato · escala log', 'Izquierda es más rápido · lineal'],
        corners: ['MÁS BARATO', 'MÁS RÁPIDO'],
      },
      tasks: {
        eyebrow: '03 · Habilidades reales',
        h2Pre: 'En qué destaca Alex de verdad — ',
        h2Accent: 'pruébalo en vivo',
        sub: 'Sin métricas vacías. Tareas humanas reales, comparaciones limpias y un botón Probar que ejecuta una prueba real en Alex ahora mismo.',
      },
      silicon: {
        eyebrow: '04 · Silicio y sesiones largas',
        h2Pre: 'El turno 100 cuesta lo mismo que el ',
        h2Accent: 'turno 1',
        sub: 'Las APIs en la nube cobran todo el historial en cada turno. Nuestra caché de prefijo reutiliza 99,3% de la sesión en silicio dedicado, manteniendo el costo plano hasta 239K tokens.',
        cloudLbl: 'API en la nube · $0,0772 / paso',
        alexLbl: 'Alex · $0,00046 / paso (169× más barato)',
        axisLbl: 'Longitud de conversación (tokens) · 99,3% caché · 0,34–0,58s primer token',
        kpis: ['más barato en 239K tokens', 'tiempo al primer token', 'velocidad pico solo'],
      },
      energy: {
        eyebrow: '05 · Energía y huella física',
        h2Pre: 'Diez novelas con ',
        h2Accent: 'media cucharadita',
        sub: 'Un millón de tokens generados (~10 novelas o 2.000 respuestas largas) consume 16,6 Wh en la pared (14,45 Wh piso GPU en lote × PUE 1,15). Así se traduce a cosas cotidianas:',
        barTitle: 'Electricidad por 1M tokens generados (izquierda es más limpio)',
        gridFoot: 'Red hidroeléctrica de Brasil (90 gCO2e/kWh): 1,5 g CO2e por 1M tokens — menos que hervir media taza de té.',
        fp: [
          { tag: 'Agua de enfriamiento · 1M tokens', em: '30 mL', rest: ' — dos cucharadas', desc: 'Una respuesta de 500 tokens usa 0,015 mL — un tercio de una sola gota.', vsL: 'Nube frontera (~300 Wh): botella de 540 mL', vsR: '18× menos agua' },
          { tag: 'Equivalente en gasolina · 1M tokens', em: '1,9 mL', rest: ' — media cucharadita', desc: 'Diez novelas completas equivalen al combustible para manejar un auto 22 metros.', vsL: 'Nube frontera (~300 Wh): ~34 mL (~400 m)', vsR: '18× menos gasolina' },
          { tag: 'Batería de teléfono · 1M tokens', em: '1,1', rest: ' cargas de smartphone', desc: 'Una respuesta usa 0,05% de batería y cuesta US$ 0,00004.', vsL: 'Nube frontera (~300 Wh): ~20 cargas', vsR: '1,1 vs 20' },
          { tag: 'Cerebro humano · respuesta eco de 500 tokens', em: '~1,5 s', rest: ' de actividad cerebral', desc: 'En modo eco por lotes, generar 500 tokens consume unos 30 julios. A 20 W, el cerebro humano gasta esa energía en unos 1,5 segundos.', vsL: 'Consumo mostrado en directo en cada respuesta', vsR: '~30 J / 500 tokens' },
        ],
      },
      evolution: {
        eyebrow: '06 · Evolución diaria en vivo',
        h2Pre: '¿Mejoró Alex ',
        h2Accent: 'hoy?',
        sub: 'Obtenido en vivo de recibos firmados — cada métrica sigue su propia curva día a día automáticamente (el único lugar donde aparecen versiones previas).',
        todayYes: 'Sí — Alex mejoró el',
        todaySteady: 'Estable en los recibos del',
        steady: 'Estable',
        since: 'desde',
        updated: 'En vivo · actualizado',
        metrics: ['Sigue reglas estrictas', 'Portugués (ENEM)', 'Claridad al escribir', 'Matemáticas multi-paso', 'Energía / 1M (GPU igualada)', 'Ciencia avanzada'],
      },
    },
    caps: [
      { title: 'Sigue reglas exactas sin fallar', desc: 'Dale 8 restricciones de formato, conteo de palabras y JSON a la vez sin cometer ni un desliz.' },
      { title: 'Matemáticas paso a paso sin adivinar', desc: 'Resuelve problemas de olimpiada y finanzas sin perder un signo en el camino.' },
      { title: 'Portugués brasileño natural y exámenes', desc: '94,5% en ENEM, 91,0% en BLUEX (FUVEST/UNICAMP), 58,5% en OAB (aprobado >=50%) y 96,5% en ASSIN 2.' },
      { title: 'Ciencia difícil y profundidad técnica', desc: 'Resuelve física, química y biología nivel doctorado donde una búsqueda rápida falla.' },
      { title: 'Recuerda una sesión de 3 horas', desc: 'Envía un log real ruidoso de 3 horas de ingeniería a Alex y le pide 3 decisiones enterradas en las horas 1–3.' },
      { title: 'Trabajando solo en la terminal', desc: 'Barrido en vivo de 66 tareas en Terminal-Bench 4.1 dentro de contenedores Linux con 98,5%–99,2% de caché Radix. La nota oficial se publica al completar 66/66.' },
    ],
    sweepingLbl: 'En curso…',
    tryMe: 'Probar ▸',
    inputPlaceholder: 'Pregúntale a Alex lo que quieras…',
    tryTask: 'Probar tarea',
    whisperIdle: 'Toca a Alex o desliza para explorar',
    whisperOn: (num, lbl) => `En ${num} ${lbl} · toca para hablar`,
    whisperSpeaking: 'Hablando…',
    whisperThinking: 'Pensando…',
    brainUnit: 's cerebro',
    footerSummary: 'Recibos firmados, metodología y atribución de voz',
    localeApi: 'es-ES',
  },
}

const CAPABILITIES = [
  {
    id: 'rules', badge: '77.7%', source: 'IFBench 300', mode: 'think',
    rows: [
      { name: 'Alex', v: 77.7, color: COLORS.alex, alex: true },
      { name: 'GPT-5.2 Codex', v: 77.6, color: COLORS.sol },
      { name: 'GLM-5.3 320B', v: 49.7, color: COLORS.other },
      { name: 'Qwen 4 35B-A3B', v: 45.0, color: COLORS.qwen },
    ],
    prompts: [
      'Explain why solar panels get cheaper over time in exactly 2 sentences, use ZERO adverbs ending in "-ly", include the word "glass", and end with {"ok":true}.',
      'List 4 Brazilian cities in reverse alphabetical order, lowercase only, separated by semicolons, with no trailing period.',
    ],
  },
  {
    id: 'math', badge: '96.7%', source: 'AIME 2025 · 29/30', mode: 'think',
    rows: [
      { name: 'GPT-5.2', v: 99.0, color: COLORS.sol },
      { name: 'Alex', v: 96.7, color: COLORS.alex, alex: true },
      { name: 'DeepSeek V3.2', v: 96.7, color: COLORS.deepseek },
      { name: 'Qwen 4 35B-A3B', v: 93.3, color: COLORS.qwen },
    ],
    prompts: [
      'Find the sum of all positive integers n such that (n + 12) divides (n^2 + 48). Show concise steps and the final integer.',
      'How many 3-digit positive integers have the sum of their digits equal to 14 and are divisible by 5? Show concise steps.',
    ],
  },
  {
    id: 'ptbr', badge: '94.5% ENEM', source: 'ENEM 94.5% · BLUEX 91.0% · OAB 58.5% · ASSIN 2 96.5%', mode: 'instant',
    rows: [
      { name: 'GLM-5.3 320B', v: 96.0, color: COLORS.other },
      { name: 'Alex v2', v: 94.5, color: COLORS.alex, alex: true },
      { name: 'Alex v1', v: 86.0, color: COLORS.sol },
      { name: 'Flint-v1.1', v: 81.5, color: COLORS.qwen },
    ],
    prompts: [
      'Questão estilo OAB: Um contrato de compra e venda assinado por jovem de 17 anos sem assistência dos pais é nulo ou anulável? Responda em português claro com o artigo do Código Civil.',
      'Questão estilo ENEM/BLUEX: Por que a matriz elétrica brasileira tem menor intensidade de carbono por kWh do que redes baseadas em carvão, e qual o principal risco climático dessa dependência? Responda em 3 frases objetivas.',
    ],
  },
  {
    id: 'science', badge: '86.4%', source: 'GPQA Diamond', mode: 'think',
    rows: [
      { name: 'Claude Opus 5', v: 93.7, color: COLORS.opus },
      { name: 'Qwen 4 35B-A3B', v: 86.9, color: COLORS.qwen },
      { name: 'Alex', v: 86.4, color: COLORS.alex, alex: true },
      { name: 'GLM-5.3 320B', v: 81.3, color: COLORS.other },
    ],
    prompts: [
      'Why does a fast-spinning bicycle wheel suspended from one end of its axle precess horizontally instead of falling straight down? Keep it crisp and exact.',
      'In PCR, why does using a primer with too high GC content at the 3\' end hurt specificity? Explain in 3 short sentences.',
    ],
  },
  {
    id: 'memory', badge: '100% recall', source: '234K context · live log', mode: 'instant', haystack: true,
    rows: [
      { name: 'Alex (full)', v: 100.0, color: COLORS.alex, alex: true },
      { name: 'Alex (4K + 32K)', v: 100.0, color: COLORS.sol },
      { name: '4K summary only', v: 50.0, color: COLORS.opus },
    ],
    prompts: [
      'From the 3-hour log above, find the 3 buried team decisions (from @maya, @rafael, and @elena) and output ONLY the exact final JSON config for global, staging, and production (including the audit ticket ID), followed by one short sentence explaining why production stays at 250ms.',
    ],
  },
  {
    id: 'coding', badge: '66-task sweep live', early: true, source: 'Terminal-Bench 4.1 · 98.5–99.2% KV hit', mode: 'think',
    rows: [
      { name: 'Claude Code', v: 42.4, color: COLORS.opus },
      { name: 'Opencode', v: 40.9, color: COLORS.hydrogen },
      { name: 'DeepSeek Harness', v: 36.9, color: COLORS.deepseek },
      { name: 'Alex 0.5.0', v: null, color: COLORS.alex, alex: true },
    ],
    prompts: [
      'A Linux container running as UID 1000 fails with EACCES writing to a mounted `/data/cache` volume owned by root. Give the cleanest 2-line fix without running the app as root.',
    ],
  },
]

function buildCompactSessionLog() {
  const services = ['ingress-edge', 'worker-pool', 'ledger-sync', 'cache-router', 'billing-cron']
  const lines = ['=== 3-HOUR WORK SESSION LOG (09:00 -> 12:00 UTC) ===']
  for (let i = 0; i < 9; i += 1) {
    const mins = Math.floor((i / 9) * 180)
    const hh = String(9 + Math.floor(mins / 60)).padStart(2, '0')
    const mm = String(mins % 60).padStart(2, '0')
    lines.push(`[${hh}:${mm}Z] ${services[i % services.length]} ok p95=${22 + (i * 5)}ms`)
    if (i === 1) lines.push('[09:14Z] @maya: Global default retry_delay_ms=250, max_retries=4.')
    if (i === 5) lines.push('[11:08Z] @rafael: Override ONLY staging retry_delay_ms=600; keep global/prod unchanged.')
    if (i === 7) lines.push('[11:47Z] @elena: Audit rule: production retry_delay_ms must NEVER exceed 300ms (keep 250ms) + "audit_ticket":"SEC-419".')
  }
  return lines.join('\n')
}

function makeStopIcon(kind) {
  const s = svgEl('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'aria-hidden': 'true' })
  if (kind === 'compass') {
    s.append(svgEl('circle', { cx: '12', cy: '12', r: '9' }), svgEl('path', { d: 'm16.2 7.8-2.4 6-6 2.4 2.4-6 6-2.4Z' }))
  } else if (kind === 'clock') {
    s.append(svgEl('circle', { cx: '12', cy: '13', r: '8' }), svgEl('path', { d: 'M12 9v4l2.5 1.5' }), svgEl('path', { d: 'M9 2h6' }))
  } else if (kind === 'target') {
    s.append(svgEl('circle', { cx: '12', cy: '12', r: '9' }), svgEl('circle', { cx: '12', cy: '12', r: '5' }), svgEl('circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor' }))
  } else if (kind === 'chip') {
    s.append(svgEl('rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' }), svgEl('path', { d: 'M9 1v5M15 1v5M9 18v5M15 18v5M1 9h5M1 15h5M18 9h5M18 15h5' }))
  } else if (kind === 'bolt') {
    s.append(svgEl('path', { d: 'M13 2 4 14h7l-1 8 9-12h-7l1-8Z' }))
  } else {
    s.append(svgEl('path', { d: 'M3 17l6-6 4 4 8-8' }), svgEl('path', { d: 'M15 7h6v6' }))
  }
  return s
}

function makeSpeakerIcon() {
  const s = svgEl('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'aria-hidden': 'true' })
  s.append(svgEl('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }), svgEl('path', { d: 'M15.5 8.5a5 5 0 0 1 0 7' }))
  return s
}

function makePlayIcon(paused = false) {
  const s = svgEl('svg', { viewBox: '0 0 14 14', fill: 'currentColor', 'aria-hidden': 'true' })
  if (paused) {
    s.append(svgEl('rect', { x: '2.5', y: '2', width: '3.2', height: '10', rx: '0.8' }), svgEl('rect', { x: '8.3', y: '2', width: '3.2', height: '10', rx: '0.8' }))
  } else {
    s.append(svgEl('path', { d: 'M3 1.5v11l9.5-5.5z' }))
  }
  return s
}

const ROUTE_FALLBACK_RATES = {
  'alex-eco': { input: 0.023221, output: 0.046587, whPer1m: 14.45 },
  'alex-voice': { input: 0.02763, output: 0.125517, whPer1m: 109.96 },
}

function computeTelemetry(promptTok, outTok, ttftMs, elapsedMs, doneMeta, routeMeta) {
  const pTok = Math.max(0, Number(doneMeta?.prompt_tokens ?? promptTok ?? 0))
  const oTok = Math.max(1, Number(doneMeta?.completion_tokens ?? outTok ?? 1))
  const totalMs = Math.max(1, Number(doneMeta?.elapsed_ms ?? elapsedMs ?? 1))
  const tokPerS = Number.isFinite(doneMeta?.tok_per_s) && doneMeta.tok_per_s > 0
    ? +doneMeta.tok_per_s.toFixed(1)
    : null
  const routeKey = doneMeta?.route ?? routeMeta?.route ?? BENCH_CHAT_MODEL
  const fallbackRate = ROUTE_FALLBACK_RATES[routeKey] ?? ROUTE_FALLBACK_RATES[BENCH_CHAT_MODEL]
  const prices = doneMeta?.route_usd_per_1m ?? routeMeta?.route_usd_per_1m
  const realCostUsd = Number.isFinite(doneMeta?.list_cost_usd) && doneMeta.list_cost_usd >= 0
    ? doneMeta.list_cost_usd
    : (prices && Number.isFinite(prices.input) && Number.isFinite(prices.output)
      ? (pTok * prices.input + oTok * prices.output) / 1_000_000
      : (pTok * fallbackRate.input + oTok * fallbackRate.output) / 1_000_000)
  const whPer1m = Number.isFinite(doneMeta?.wh_per_1m_out) && doneMeta.wh_per_1m_out > 0
    ? doneMeta.wh_per_1m_out
    : (Number.isFinite(routeMeta?.wh_per_1m_out) && routeMeta.wh_per_1m_out > 0 ? routeMeta.wh_per_1m_out : fallbackRate.whPer1m)
  const energyWh = Number.isFinite(doneMeta?.energy_wh) && doneMeta.energy_wh >= 0
    ? doneMeta.energy_wh
    : ((oTok + 0.35 * pTok) / 1_000_000) * whPer1m * 1.15
  const energyMwh = +(energyWh * 1_000).toFixed(2)
  const joules = +(energyWh * 3_600).toFixed(1)
  const brainSeconds = +(joules / 20).toFixed(2)
  return { promptTok: pTok, outTok: oTok, tokPerS, ttftMs: Math.max(1, Math.round(doneMeta?.ttft_ms ?? ttftMs ?? totalMs)), realCostUsd, energyMwh, joules, brainSeconds }
}

function detectInitialLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY)
    if (saved && I18N[saved]) return saved
  } catch { /* ignore storage errors */ }
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language || 'en']
  for (const raw of langs) {
    const lc = String(raw || '').toLowerCase()
    if (lc.startsWith('pt')) return 'pt-BR'
    if (lc.startsWith('es')) return 'es'
    if (lc.startsWith('en')) return 'en'
  }
  return 'en'
}

export async function mountBenchTour() {
  const track = byId('bt-track')
  if (!track) return

  let lang = detectInitialLang()
  let voiceEnabled = false
  let speechAvailable = true
  let autoTour = false
  let currentStopIdx = -1
  let enteredStageOnce = false
  let programmaticScrollUntil = 0
  let narrateDebounce = null
  let autoTourTimer = null
  let fallbackSpeechTimer = null
  let speechAbort = null
  let chatInFlight = false
  let activeSeq = 0
  let lastStopKey = ''
  const stopCards = new Map()
  let evolutionScript = ''
  let benchData = null
  let voiceLevel = 0
  let scrollProgress = 0

  // Audio playback + real frequency-band clay lip-sync
  let audioCtx = null
  let mediaSourceNode = null
  let analyser = null
  let freqBuf = null
  let currentAudio = null
  let pumping = false
  let speakSeq = 0

  const spriteEl = byId('bt-alex-sprite')
  const glowEl = byId('bt-alex-glow')
  const waveEl = byId('bt-presence-wave')
  const whisperEl = byId('bt-presence-whisper')
  const stopVoiceBtn = byId('bt-stop-voice')
  const voiceBtn = byId('bt-voice-btn')
  const feedEl = byId('bt-feed')
  const heroAlex = byId('bt-hero-alex')

  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

  // 1. Atmospheric particle field
  const canvas = byId('bt-field')
  if (canvas) {
    const ctx = canvas.getContext('2d')
    const particles = Array.from({ length: 120 }, (_, i) => ({
      x: Math.random(),
      y: Math.random(),
      z: 0.35 + Math.random() * 0.65,
      r: 0.7 + Math.random() * 1.4,
      vx: (Math.random() - 0.5) * 0.00016,
      vy: (Math.random() - 0.5) * 0.00012,
      hue: i % 5 === 0 ? 'gold' : i % 7 === 0 ? 'olive' : 'base',
    }))
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(window.innerWidth * dpr)
      canvas.height = Math.round(window.innerHeight * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    window.addEventListener('resize', resize, { passive: true })
    const tick = () => {
      const W = window.innerWidth
      const H = window.innerHeight
      ctx.clearRect(0, 0, W, H)
      const isDay = document.documentElement.dataset.theme === 'day'
      const boost = 1 + voiceLevel * 3.4
      for (const p of particles) {
        if (!reduceMotion) {
          p.x = (p.x + p.vx * boost + 1) % 1
          p.y = (p.y + p.vy * boost - scrollProgress * 0.00007 + 1) % 1
        }
        const px = p.x * W
        const py = ((p.y - scrollProgress * 0.1 * p.z + 2) % 1) * H
        const rad = p.r * (1 + voiceLevel * 0.8 * p.z)
        ctx.beginPath()
        ctx.arc(px, py, rad, 0, Math.PI * 2)
        if (p.hue === 'gold') ctx.fillStyle = isDay ? 'rgba(140,92,8,0.22)' : `rgba(217,180,90,${0.2 + voiceLevel * 0.4})`
        else if (p.hue === 'olive') ctx.fillStyle = isDay ? 'rgba(13,122,91,0.18)' : `rgba(51,214,168,${0.16 + voiceLevel * 0.32})`
        else ctx.fillStyle = isDay ? 'rgba(42,29,18,0.1)' : `rgba(235,230,218,${0.12 + voiceLevel * 0.16})`
        ctx.fill()
      }
      if (!reduceMotion) window.requestAnimationFrame(tick)
    }
    tick()
  }

  // 2. Dead-center locked stop-motion clay Alex animator
  const alexPet = {
    expression: 'calm',
    isSpeaking: false,
    lastActivity: Date.now(),
    lastStepAt: 0,
    lastTalkFrame: -1,
    touch() {
      this.lastActivity = Date.now()
      if (this.expression === 'asleep') this.setExpression('calm')
    },
    setWhisper(msg) {
      if (whisperEl) whisperEl.textContent = msg
    },
    setExpression(expr) {
      const clean = EXPR_INDEX[expr] !== undefined ? expr : 'calm'
      this.expression = clean
      this.lastActivity = Date.now()
      if (spriteEl) spriteEl.setAttribute('aria-label', `Alex expression: ${clean}`)
      if (!this.isSpeaking) this.renderStatic(clean)
    },
    renderStatic(expr) {
      if (!spriteEl) return
      const idx = EXPR_INDEX[expr] ?? 0
      spriteEl.classList.remove('is-speaking')
      spriteEl.style.backgroundPosition = `${(idx / 6) * 100}% 0%`
      if (glowEl) glowEl.style.opacity = expr === 'delighted' ? '0.46' : expr === 'focused' ? '0.30' : '0.20'
    },
    setSpeakingAmplitude(norm, nowMs = performance.now(), bands = null) {
      if (!spriteEl) return
      this.lastActivity = Date.now()
      if (norm <= 0.01) {
        this.isSpeaking = false
        this.lastTalkFrame = -1
        this.renderStatic(this.expression)
        if (waveEl) waveEl.hidden = true
        if (whisperEl) whisperEl.hidden = false
        if (stopVoiceBtn) stopVoiceBtn.hidden = true
        return
      }
      this.isSpeaking = true
      if (waveEl) waveEl.hidden = false
      if (whisperEl) whisperEl.hidden = true
      if (stopVoiceBtn) stopVoiceBtn.hidden = false
      if (nowMs - this.lastStepAt >= 105) {
        this.lastStepAt = nowMs
        if (norm < 0.08) {
          spriteEl.classList.add('is-speaking')
          spriteEl.style.backgroundPosition = '0% 0%'
          this.lastTalkFrame = 0
        } else {
          let next = 2
          if (bands) {
            if (bands.high > bands.mid * 0.92 && bands.high > 0.16) next = 3
            else if (bands.low > bands.mid * 1.15 && norm < 0.34) next = 1
            else if (norm >= 0.24) next = 2
            else next = 1
          } else {
            next = norm >= 0.32 ? 2 : norm >= 0.18 ? 3 : 1
          }
          if (next === this.lastTalkFrame && norm >= 0.16) {
            next = next === 2 ? 3 : next === 3 ? 1 : 2
          }
          this.lastTalkFrame = next
          spriteEl.classList.add('is-speaking')
          spriteEl.style.backgroundPosition = `${(next / 3) * 100}% 0%`
        }
      }
      if (glowEl) glowEl.style.opacity = String(Math.min(0.72, 0.22 + norm * 0.55))
    },
  }

  // Natural idle blink (no setInterval — polite chained setTimeout)
  const scheduleBlink = () => {
    window.setTimeout(() => {
      if (!alexPet.isSpeaking && (alexPet.expression === 'calm' || alexPet.expression === 'pleased' || alexPet.expression === 'curious')) {
        alexPet.renderStatic('asleep')
        window.setTimeout(() => {
          if (!alexPet.isSpeaking) alexPet.renderStatic(alexPet.expression)
        }, 140)
      }
      scheduleBlink()
    }, 4500 + Math.random() * 3400)
  }
  if (!reduceMotion) scheduleBlink()

  function syncVoiceUI() {
    if (!voiceBtn) return
    voiceBtn.setAttribute('aria-pressed', String(voiceEnabled))
    voiceBtn.classList.toggle('is-on', voiceEnabled)
  }

  function idleWhisperText() {
    const L = I18N[lang] || I18N.en
    if (currentStopIdx >= 0) {
      const st = STOP_DEFS[currentStopIdx]
      return L.whisperOn(st.num, L.stops[currentStopIdx])
    }
    return L.whisperIdle
  }

  function disconnectAudioNodes() {
    if (mediaSourceNode) {
      try { mediaSourceNode.disconnect() } catch { /* ignore */ }
      mediaSourceNode = null
    }
    if (analyser) {
      try { analyser.disconnect() } catch { /* ignore */ }
      analyser = null
    }
    freqBuf = null
  }

  function stopAudio({ restoreWhisper = true } = {}) {
    speakSeq += 1
    if (fallbackSpeechTimer) {
      window.clearTimeout(fallbackSpeechTimer)
      fallbackSpeechTimer = null
    }
    if (speechAbort) {
      try { speechAbort.abort() } catch { /* ignore */ }
      speechAbort = null
    }
    if (currentAudio) {
      try { currentAudio.pause() } catch { /* ignore */ }
      if (currentAudio._blobUrl) {
        try { URL.revokeObjectURL(currentAudio._blobUrl) } catch { /* ignore */ }
      }
      currentAudio = null
    }
    disconnectAudioNodes()
    pumping = false
    voiceLevel = 0
    alexPet.setSpeakingAmplitude(0)
    if (restoreWhisper) alexPet.setWhisper(idleWhisperText())
  }

  function pumpAnalyser() {
    if (!currentAudio || currentAudio.paused || !analyser) {
      pumping = false
      voiceLevel = 0
      alexPet.setSpeakingAmplitude(0)
      return
    }
    pumping = true
    analyser.getByteFrequencyData(freqBuf)
    let sum = 0
    let low = 0
    let mid = 0
    let high = 0
    for (let i = 0; i < 24; i += 1) {
      const v = freqBuf[i] || 0
      sum += v
      if (i < 6) low += v
      else if (i < 15) mid += v
      else high += v
    }
    const norm = Math.min(1, sum / (24 * 160))
    voiceLevel = norm
    alexPet.setSpeakingAmplitude(norm, performance.now(), {
      low: low / (6 * 255),
      mid: mid / (9 * 255),
      high: high / (9 * 255),
    })
    const bars = waveEl?.querySelectorAll('i')
    if (bars) {
      bars.forEach((b, idx) => {
        const v = freqBuf[idx * 3 + 2] || 0
        b.style.height = `${Math.max(4, Math.round((v / 255) * 17))}px`
      })
    }
    window.requestAnimationFrame(pumpAnalyser)
  }

  async function speakText(text, onEnded = null, { allowRetry = false, locale = I18N[lang].localeApi } = {}) {
    const clean = normalizeForSpeech(text, locale).slice(0, 420)
    if (!clean) {
      if (onEnded) onEnded()
      return
    }
    stopAudio({ restoreWhisper: false })
    const mySeq = ++speakSeq
    const L = I18N[lang] || I18N.en
    if (!speechAvailable && !allowRetry) {
      alexPet.setWhisper(idleWhisperText())
      if (onEnded) {
        fallbackSpeechTimer = window.setTimeout(() => {
          fallbackSpeechTimer = null
          if (mySeq === speakSeq) onEnded()
        }, 3600)
      }
      return
    }
    alexPet.setWhisper(L.whisperSpeaking)
    const ac = new AbortController()
    speechAbort = ac
    let blobUrl = null
    try {
      const res = await fetch(SPEECH_API_URL, {
        method: 'POST',
        credentials: 'omit',
        signal: ac.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean, locale, format: 'wav' }),
      })
      if (speechAbort === ac) speechAbort = null
      if (mySeq !== speakSeq) return
      if (res.status === 503) {
        const errBody = await res.json().catch(() => null)
        if (errBody?.error === 'hero_tts_unconfigured') speechAvailable = false
        if (mySeq !== speakSeq) return
        alexPet.setWhisper(idleWhisperText())
        if (onEnded) {
          fallbackSpeechTimer = window.setTimeout(() => {
            fallbackSpeechTimer = null
            if (mySeq === speakSeq) onEnded()
          }, 3600)
        }
        return
      }
      if (!res.ok) {
        alexPet.setWhisper(idleWhisperText())
        if (onEnded && mySeq === speakSeq) onEnded()
        return
      }
      speechAvailable = true
      const blob = await res.blob()
      if (mySeq !== speakSeq) return
      blobUrl = URL.createObjectURL(blob)
      const audio = new Audio(blobUrl)
      audio._blobUrl = blobUrl
      currentAudio = audio
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext
        audioCtx = new AC()
      }
      if (audioCtx.state === 'suspended') await audioCtx.resume()
      if (mySeq !== speakSeq) return
      mediaSourceNode = audioCtx.createMediaElementSource(audio)
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 128
      freqBuf = new Uint8Array(analyser.frequencyBinCount)
      mediaSourceNode.connect(analyser)
      analyser.connect(audioCtx.destination)
      const finishPlayback = () => {
        if (currentAudio === audio) {
          if (audio._blobUrl) {
            try { URL.revokeObjectURL(audio._blobUrl) } catch { /* ignore */ }
          }
          currentAudio = null
          disconnectAudioNodes()
          pumping = false
          voiceLevel = 0
          alexPet.setSpeakingAmplitude(0)
          alexPet.setWhisper(idleWhisperText())
          if (onEnded && mySeq === speakSeq) onEnded()
        }
      }
      audio.addEventListener('ended', finishPlayback, { once: true })
      audio.addEventListener('error', finishPlayback, { once: true })
      await audio.play()
      if (mySeq !== speakSeq) return
      pumpAnalyser()
    } catch {
      if (speechAbort === ac) speechAbort = null
      if (blobUrl && (!currentAudio || currentAudio._blobUrl === blobUrl)) {
        try { URL.revokeObjectURL(blobUrl) } catch { /* ignore */ }
      }
      if (currentAudio && currentAudio._blobUrl === blobUrl) currentAudio = null
      if (mySeq === speakSeq) {
        disconnectAudioNodes()
        pumping = false
        voiceLevel = 0
        alexPet.setSpeakingAmplitude(0)
        alexPet.setWhisper(idleWhisperText())
        if (onEnded) onEnded()
      }
    }
  }

  // 3. Safe DOM Message & Sentence Renderer (pure DOM nodes only)
  function createMsgCard(role, { ctx = null, speechLocale } = {}) {
    const box = el('div', { className: `bt-msg ${role}` })
    let title = null
    let snippet = null
    if (role === 'alex' && ctx) {
      title = el('strong', {}, [ctx.title])
      snippet = el('span', {}, [ctx.snippet ? ` · ${ctx.snippet}` : ''])
      box.append(el('div', { className: 'bt-ctx-reply' }, [title, snippet]))
    }

    const body = el('div', { className: 'bt-msg-body' })
    box.append(body)

    let thinkStatus = null
    let thinkDrawer = null
    let thinkBody = null
    const showThinkingStatus = (label) => {
      if (!thinkStatus && !thinkDrawer) {
        thinkStatus = el('div', { className: 'bt-think-status' }, [label])
        box.insertBefore(thinkStatus, body)
      }
    }
    const clearThinkingStatus = () => {
      if (thinkStatus) {
        thinkStatus.remove()
        thinkStatus = null
      }
    }
    const appendReasoningText = (chunk, label) => {
      clearThinkingStatus()
      if (!thinkDrawer) {
        thinkDrawer = el('details', { className: 'bt-think-drawer' })
        thinkDrawer.open = true
        const sum = el('summary', {}, [label])
        thinkBody = el('div', { className: 'bt-think-body' })
        thinkDrawer.append(sum, thinkBody)
        box.insertBefore(thinkDrawer, body)
      }
      thinkBody.textContent += chunk
      thinkBody.scrollTop = thinkBody.scrollHeight
    }
    const closeThinking = () => {
      clearThinkingStatus()
      if (thinkDrawer) thinkDrawer.open = false
    }

    let speakBtn = null
    let tel = null
    if (role === 'alex') {
      const foot = el('div', { className: 'bt-msg-foot' })
      const actions = el('div', { className: 'bt-msg-actions' })
      speakBtn = el('button', {
        type: 'button',
        className: 'bt-icon-btn',
        title: 'Listen',
        'aria-label': 'Listen',
      }, [makeSpeakerIcon()])
      speakBtn.hidden = true
      speakBtn.addEventListener('click', () => {
        setAutoTour(false)
        voiceEnabled = true
        syncVoiceUI()
        speakText(speakBtn.dataset.text, null, { allowRetry: true, locale: speechLocale })
      })
      actions.append(speakBtn)
      tel = el('div', { className: 'bt-msg-meta' })
      tel.hidden = true
      foot.append(actions, tel)
      box.append(foot)
    }

    feedEl.append(box)
    feedEl.scrollTop = feedEl.scrollHeight
    return { box, title, snippet, body, speakBtn, tel, showThinkingStatus, appendReasoningText, closeThinking }
  }

  function renderTelemetry(telEl, t) {
    if (!telEl || !t) return
    const L = I18N[lang] || I18N.en
    telEl.hidden = false
    const costStr = t.realCostUsd < 0.00001 ? '$0.00001' : `$${t.realCostUsd.toFixed(5)}`
    const inStr = t.promptTok > 2000 ? `${t.promptTok.toLocaleString()} in · ` : ''
    const rate = t.tokPerS === null ? '' : ` · ${t.tokPerS} tok/s`
    telEl.replaceChildren(
      el('span', {}, [`${inStr}${costStr}${rate}`]),
      el('em', {}, [`${t.brainSeconds}${L.brainUnit}`]),
    )
    feedEl.scrollTop = feedEl.scrollHeight
  }

  function createSentenceRenderer(container) {
    let rawBuf = ''
    let inCode = false
    let codeEl = null
    let codeText = ''
    let sentenceEl = null

    const ensureSentence = () => {
      if (!sentenceEl) {
        sentenceEl = el('span', { className: 'bt-sent-in' })
        container.append(sentenceEl)
      }
      return sentenceEl
    }

    const highlightJson = (pre, src) => {
      const frag = document.createDocumentFragment()
      const re = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?)|\b(true|false|null)\b|([{}\[\],:])|(\s+)|([^\s{}\[\],:]+)/g
      let m
      while ((m = re.exec(src))) {
        if (m[1] && m[2]) {
          frag.append(el('span', { className: 'jk' }, [m[1]]), el('span', { className: 'jp' }, [m[2]]))
        } else if (m[1] || m[3] || m[4] || m[5]) {
          const cls = m[1] ? 'js' : m[3] ? 'jn' : m[4] ? 'jb' : 'jp'
          frag.append(el('span', { className: cls }, [m[0]]))
        } else {
          frag.append(document.createTextNode(m[0]))
        }
      }
      pre.replaceChildren(frag)
    }

    const appendInline = (target, text) => {
      const parts = text.split(/(`[^`]+`)/g)
      for (const p of parts) {
        if (!p) continue
        if (p.startsWith('`') && p.endsWith('`') && p.length > 2) {
          target.append(el('code', { className: 'bt-inline-code' }, [p.slice(1, -1)]))
        } else {
          target.append(document.createTextNode(p))
        }
      }
    }

    const appendProse = (text) => {
      const clean = text.replace(/\*\*/g, '')
      const parts = clean.split(/(?<=[.!?])(?=\s)|\n/)
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]
        if (part) appendInline(ensureSentence(), part)
        if (i < parts.length - 1) {
          if (clean.includes('\n') && !/[.!?]$/.test(part)) ensureSentence().append(document.createTextNode('\n'))
          sentenceEl = null
        }
      }
    }

    const flush = (forceEnd = false) => {
      while (rawBuf.length > 0) {
        const fenceIdx = rawBuf.indexOf('```')
        if (fenceIdx >= 0) {
          const before = rawBuf.slice(0, fenceIdx)
          if (before) {
            if (inCode && codeEl) { codeText += before; codeEl.textContent = codeText }
            else appendProse(before)
          }
          const nl = rawBuf.indexOf('\n', fenceIdx + 3)
          if (!inCode) {
            if (nl < 0 && !forceEnd) { rawBuf = rawBuf.slice(fenceIdx); return }
            inCode = true
            sentenceEl = null
            codeText = ''
            codeEl = el('pre', { className: 'bt-json-card' })
            container.append(codeEl)
            rawBuf = nl >= 0 ? rawBuf.slice(nl + 1) : ''
          } else {
            if (codeEl) highlightJson(codeEl, codeText)
            inCode = false
            codeEl = null
            codeText = ''
            sentenceEl = null
            rawBuf = rawBuf.slice(fenceIdx + 3).replace(/^\n/, '')
          }
        } else {
          const safeLen = forceEnd ? rawBuf.length : Math.max(0, rawBuf.length - 3)
          if (safeLen === 0) return
          const take = rawBuf.slice(0, safeLen)
          rawBuf = rawBuf.slice(safeLen)
          if (inCode && codeEl) { codeText += take; codeEl.textContent = codeText }
          else appendProse(take)
        }
      }
      if (forceEnd && codeEl) highlightJson(codeEl, codeText)
      feedEl.scrollTop = feedEl.scrollHeight
    }

    return {
      push(text) { rawBuf += text; flush(false) },
      finish(cb) { flush(true); if (cb) cb() },
    }
  }

  // 4. Live Production Chat Stream via /api/alexandria/chat (SSE, zero-PII, credentials: omit)
  const chatHistory = []
  async function runLiveChat(userPrompt, { ctx = null, mode = 'instant', haystack = false, speakAfter = false } = {}) {
    if (chatInFlight) return
    chatInFlight = true
    setAutoTour(false)
    window.clearTimeout(narrateDebounce)
    stopAudio({ restoreWhisper: false })
    const L = I18N[lang] || I18N.en
    const u = createMsgCard('user')
    u.body.textContent = userPrompt

    alexPet.setExpression('focused')
    alexPet.setWhisper(L.whisperThinking)
    const a = createMsgCard('alex', { ctx, speechLocale: L.localeApi })
    if (mode === 'think') a.showThinkingStatus(L.whisperThinking)
    const renderer = createSentenceRenderer(a.body)

    const fullUserMsg = (haystack ? `${buildCompactSessionLog()}\n\n---\n${userPrompt}` : userPrompt).slice(0, 1180)
    const candidateHistory = haystack
      ? [{ role: 'user', content: fullUserMsg }]
      : [...chatHistory, { role: 'user', content: fullUserMsg }].slice(-6)
    const payloadMsgs = candidateHistory.map(m => ({ role: m.role, content: String(m.content).slice(0, 1180) }))
    const apiEffort = mode === 'think' ? 'low' : 'off'

    const t0 = performance.now()
    let firstAt = 0
    let answerText = ''
    let thinkText = ''
    let usage = null
    let routeMeta = null
    let doneMeta = null

    try {
      const res = await fetch(CHAT_API_URL, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: BENCH_CHAT_MODEL, effort: apiEffort, locale: L.localeApi, voice_mode: false, messages: payloadMsgs }),
      })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      const processLine = (raw) => {
        const line = raw.trim()
        if (!line.startsWith('data:')) return
        const dataStr = line.slice(5).trim()
        if (!dataStr || dataStr === '[DONE]') return
        let ev
        try { ev = JSON.parse(dataStr) } catch { return }
        if (ev.type === 'meta') {
          routeMeta = ev
          if (ev.speech_enabled === false) speechAvailable = false
        }
        if (ev.type === 'thinking') {
          if (!firstAt) firstAt = performance.now()
          a.showThinkingStatus(L.whisperThinking)
        }
        const rDelta = ev.type === 'reasoning' ? ev.text : ev.choices?.[0]?.delta?.reasoning_content
        const cDelta = ev.type === 'delta' ? ev.text : ev.choices?.[0]?.delta?.content
        if (rDelta) {
          if (!firstAt) firstAt = performance.now()
          thinkText += rDelta
          a.appendReasoningText(rDelta, L.whisperThinking)
        }
        if (cDelta) {
          if (!firstAt) firstAt = performance.now()
          if (!answerText) a.closeThinking()
          answerText += cDelta
          renderer.push(cDelta)
        }
        if (ev.usage) usage = ev.usage
        if (ev.type === 'done') {
          doneMeta = ev
          if (ev.usage) usage = ev.usage
        }
      }
      while (true) {
        const { value, done } = await reader.read()
        if (done) {
          buf += dec.decode()
          if (buf) for (const raw of buf.split('\n')) processLine(raw)
          break
        }
        buf += dec.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() || ''
        for (const raw of lines) processLine(raw)
      }
      if (!doneMeta || !answerText) throw new Error('incomplete_stream')
      a.closeThinking()
      const elapsedMs = Math.max(1, Math.round(doneMeta.elapsed_ms ?? (performance.now() - t0)))
      const ttftMs = doneMeta.ttft_ms ?? (firstAt ? Math.round(firstAt - t0) : elapsedMs)
      const pTok = doneMeta.prompt_tokens ?? usage?.prompt_tokens ?? Math.max(80, Math.round(fullUserMsg.length / 4))
      const oTok = doneMeta.completion_tokens ?? usage?.completion_tokens ?? Math.max(12, Math.round((answerText.length + thinkText.length) / 4))
      const tel = computeTelemetry(pTok, oTok, ttftMs, elapsedMs, doneMeta, routeMeta)
      renderer.finish(() => renderTelemetry(a.tel, tel))
      alexPet.setExpression('pleased')
      alexPet.setWhisper(idleWhisperText())
      if (!haystack) {
        chatHistory.push({ role: 'user', content: fullUserMsg })
        chatHistory.push({ role: 'assistant', content: answerText })
      }
      if (a.speakBtn) {
        a.speakBtn.dataset.text = answerText
        a.speakBtn.hidden = false
      }
      if (voiceEnabled && speakAfter && L.localeApi === I18N[lang].localeApi && !answerText.trim().startsWith('{')) {
        speakText(answerText, null, { locale: L.localeApi })
      }
    } catch {
      a.closeThinking()
      alexPet.setExpression('sad')
      alexPet.setWhisper(idleWhisperText())
      a.body.textContent = lang === 'pt-BR'
        ? 'Não consegui alcançar o servidor ao vivo agora. Tente novamente em instantes.'
        : lang === 'es'
          ? 'No pude conectar con el servidor en vivo ahora. Inténtalo de nuevo en un momento.'
          : 'Could not reach the live model right now. Please try again in a moment.'
    } finally {
      chatInFlight = false
    }
  }

  function renderStopCard(idx) {
    const stop = STOP_DEFS[idx]
    const L = I18N[lang]
    const title = `${stop.num} ${L.stops[idx]}`
    const snippet = L.ctxSnippets[stop.id]
    const script = stop.id === 'evolution'
      ? evolutionScript || TOUR_SCRIPTS[lang].pending
      : TOUR_SCRIPTS[lang][stop.id]
    let card = stopCards.get(stop.id)
    if (!card) {
      card = createMsgCard('alex', { ctx: { title, snippet } })
      card.box.dataset.tourStop = stop.id
      stopCards.set(stop.id, card)
    }
    card.title.textContent = title
    card.snippet.textContent = snippet ? ` · ${snippet}` : ''
    card.body.textContent = script
    card.speakBtn.dataset.text = script
    card.speakBtn.hidden = false
    return script
  }

  function narrateStop(stopId, { forceSpeak = false, autoNext = false } = {}) {
    const idx = STOP_DEFS.findIndex(stop => stop.id === stopId)
    const stop = STOP_DEFS[idx]
    const L = I18N[lang]
    const shouldSpeak = forceSpeak || (voiceEnabled && !chatInFlight)
    const key = `${shouldSpeak ? 'voice' : 'quiet'}:${stopId}:${lang}`
    if (!forceSpeak && lastStopKey === key) return
    lastStopKey = key
    const seq = ++activeSeq

    alexPet.touch()
    alexPet.setWhisper(L.whisperOn(stop.num, L.stops[idx]))
    if (!shouldSpeak) {
      if (stopId === 'tasks' || stopId === 'evolution') alexPet.setExpression('pleased')
      else if (stopId === 'silicon' || stopId === 'energy') alexPet.setExpression('curious')
      else alexPet.setExpression('calm')
      if (!feedEl.children.length) renderStopCard(idx)
      return
    }

    const script = renderStopCard(idx)
    const { top, bottom } = stopCards.get(stopId).box.getBoundingClientRect()
    const feedBounds = feedEl.getBoundingClientRect()
    if (top < feedBounds.top || bottom > feedBounds.bottom) feedEl.scrollTop += top - feedBounds.top
    alexPet.setExpression(stopId === 'evolution' ? 'delighted' : 'pleased')
    speakText(script, () => {
      if (!autoTour || !autoNext || seq !== activeSeq) return
      if (idx === STOP_DEFS.length - 1) {
        setAutoTour(false)
        return
      }
      window.clearTimeout(autoTourTimer)
      autoTourTimer = window.setTimeout(() => {
        autoTourTimer = null
        if (autoTour && seq === activeSeq) jumpToStop(idx + 1, { autoNext: true })
      }, 900)
    }, { allowRetry: forceSpeak })
  }

  // 5. Build Left Chapter Spine + Scroll-Locked Stage
  const navUl = byId('bt-chapter-nav')
  clear(navUl)
  STOP_DEFS.forEach((s, idx) => {
    const btn = el('button', {
      type: 'button',
      className: idx === 0 ? 'bt-chapter-btn is-active' : 'bt-chapter-btn',
      'aria-current': idx === 0 ? 'step' : null,
    }, [
      el('span', { className: 'bt-chapter-icon' }, [makeStopIcon(s.icon)]),
      el('span', { className: 'bt-chapter-meta' }, [
        el('small', {}, [s.num]),
        el('span', { className: 'bt-chapter-label' }, [(I18N[lang] || I18N.en).stops[idx]]),
      ]),
    ])
    btn.addEventListener('click', () => { setAutoTour(false); jumpToStop(idx) })
    navUl.append(el('li', {}, [btn]))
  })

  const panels = [...document.querySelectorAll('.bt-scene[data-scene]')]

  function syncSceneInert() {
    const isDesktop = window.innerWidth > 1120
    const activeIdx = Math.max(0, currentStopIdx)
    panels.forEach((p, i) => {
      p.inert = isDesktop && i !== activeIdx
    })
    if (heroAlex) {
      heroAlex.inert = isDesktop && heroAlex.classList.contains('is-handed-off')
    }
  }

  function stopScrollTop(idx) {
    const trackTop = track.getBoundingClientRect().top + window.scrollY
    const usable = Math.max(1, track.offsetHeight - window.innerHeight)
    return Math.round(trackTop + ((idx + 0.12) / STOP_DEFS.length) * usable)
  }

  function setAutoTour(on) {
    const wasOn = autoTour
    autoTour = Boolean(on)
    if (!autoTour) {
      if (autoTourTimer) {
        window.clearTimeout(autoTourTimer)
        autoTourTimer = null
      }
      if (wasOn) activeSeq += 1
    }
    const btn = byId('bt-auto-btn')
    const lbl = byId('bt-auto-label')
    const icoHost = byId('bt-auto-ico')
    const L = I18N[lang] || I18N.en
    if (btn) {
      btn.classList.toggle('is-on', autoTour)
      btn.setAttribute('aria-pressed', String(autoTour))
    }
    if (lbl) lbl.textContent = autoTour ? L.pauseTour : L.autoTour
    if (icoHost) icoHost.replaceChildren(makePlayIcon(autoTour))
  }

  function activateStop(idx, { immediate = false, autoNext = false } = {}) {
    if (idx === currentStopIdx && !immediate) return
    currentStopIdx = idx
    const stop = STOP_DEFS[idx]
    track.dataset.arc = stop.arc
    navUl.querySelectorAll('.bt-chapter-btn').forEach((b, i) => {
      b.classList.toggle('is-active', i === idx)
      b.classList.toggle('is-visited', i < idx)
      if (i === idx) b.setAttribute('aria-current', 'step')
      else b.removeAttribute('aria-current')
    })
    panels.forEach((p, i) => p.classList.toggle('is-on', i === idx))
    syncSceneInert()
    window.clearTimeout(narrateDebounce)
    const delay = immediate ? 80 : (voiceEnabled ? 460 : 240)
    narrateDebounce = window.setTimeout(() => {
      narrateStop(stop.id, { autoNext: autoTour || autoNext })
    }, delay)
  }

  function jumpToStop(idx, { autoNext = false, instant = false } = {}) {
    const clamped = Math.max(0, Math.min(STOP_DEFS.length - 1, idx))
    const behavior = (instant || reduceMotion) ? 'instant' : 'smooth'
    programmaticScrollUntil = instant ? 0 : performance.now() + 750
    if (window.innerWidth <= 1120) {
      panels[clamped]?.scrollIntoView({ behavior, block: 'start' })
    } else {
      window.scrollTo({ top: stopScrollTop(clamped), behavior })
    }
    activateStop(clamped, { immediate: true, autoNext })
    if (instant) onScroll()
  }

  function onScroll() {
    const trackRect = track.getBoundingClientRect()
    const usable = Math.max(1, track.offsetHeight - window.innerHeight)
    const clamped = Math.max(0, Math.min(1, (-trackRect.top) / usable))
    scrollProgress = clamped
    if (heroAlex) {
      const handedOff = trackRect.top < window.innerHeight * 0.85
      heroAlex.classList.toggle('is-handed-off', handedOff)
      heroAlex.inert = window.innerWidth > 1120 && handedOff
    }
    const spineFill = byId('bt-spine-fill')
    if (spineFill) spineFill.style.height = `${(clamped * 100).toFixed(1)}%`
    if (performance.now() < programmaticScrollUntil) return
    const inStage = trackRect.top < window.innerHeight * 0.55 && trackRect.bottom > window.innerHeight * 0.2
    if (window.innerWidth > 1120 && inStage) {
      const idx = Math.min(STOP_DEFS.length - 1, Math.floor(clamped * STOP_DEFS.length))
      if (!enteredStageOnce) {
        enteredStageOnce = true
        activateStop(idx, { immediate: true })
      } else if (idx !== currentStopIdx) {
        activateStop(idx)
      }
    }
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('resize', syncSceneInert, { passive: true })
  window.addEventListener('wheel', () => { if (autoTour) setAutoTour(false) }, { passive: true })
  window.addEventListener('touchstart', () => { if (autoTour) setAutoTour(false) }, { passive: true })
  window.addEventListener('pagehide', () => {
    setAutoTour(false)
    stopAudio({ restoreWhisper: false })
  })

  // 6. Charts (Pareto Frontier, Task Cost/Time, Mini-Lollipop Skill Cards, Daily Growth Sparklines)
  function renderScatter(hostId, readoutId, cfg) {
    const host = byId(hostId)
    if (!host) return
    const readout = readoutId ? byId(readoutId) : null
    let selId = 'alex'
    const draw = () => {
      const W = cfg.W || 640
      const H = cfg.H || 270
      const pad = cfg.pad || { top: 22, right: 24, bottom: 42, left: 44 }
      const pw = W - pad.left - pad.right
      const ph = H - pad.top - pad.bottom
      const sx = v => (cfg.logX
        ? pad.left + ((Math.log10(v) - Math.log10(cfg.xMin)) / (Math.log10(cfg.xMax) - Math.log10(cfg.xMin))) * pw
        : pad.left + ((v - cfg.xMin) / (cfg.xMax - cfg.xMin)) * pw)
      const sy = v => pad.top + ph - ((v - cfg.yMin) / (cfg.yMax - cfg.yMin)) * ph

      const svg = svgEl('svg', { class: 'bt-chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': cfg.aria })
      svg.append(svgEl('rect', { x: pad.left, y: pad.top, width: pw * 0.43, height: ph * 0.43, fill: 'var(--olive-soft)', rx: 7 }))
      svg.append(svgEl('text', { x: pad.left + 9, y: pad.top + 15, fill: 'var(--olive)', 'font-family': 'var(--mono)', 'font-size': cfg.compact ? 9 : 10, 'font-weight': 600 }, [`↖ ${cfg.cornerLabel}`]))

      for (const yv of [20, 30, 40, 50, 60]) {
        const y = sy(yv)
        svg.append(svgEl('line', { x1: pad.left, y1: y, x2: W - pad.right, y2: y, stroke: 'var(--line)' }))
        svg.append(svgEl('text', { x: pad.left - 8, y: y + 3.5, 'text-anchor': 'end', fill: 'var(--text-faint)', 'font-family': 'var(--mono)', 'font-size': 10 }, [String(yv)]))
      }
      for (const xv of cfg.xTicks) {
        const x = sx(xv)
        svg.append(svgEl('line', { x1: x, y1: pad.top, x2: x, y2: pad.top + ph, stroke: 'var(--line)', 'stroke-dasharray': '3 4' }))
        svg.append(svgEl('text', { x, y: pad.top + ph + 16, 'text-anchor': 'middle', fill: 'var(--text-faint)', 'font-family': 'var(--mono)', 'font-size': 10 }, [cfg.fmtX(xv)]))
      }
      if (cfg.xLabel) svg.append(svgEl('text', { x: pad.left + pw / 2, y: H - 6, 'text-anchor': 'middle', fill: 'var(--text-muted)', 'font-size': 11 }, [cfg.xLabel]))

      const fPts = cfg.points.filter(p => p.frontier).sort((a, b) => a.x - b.x)
      if (fPts.length >= 2) {
        svg.append(svgEl('polyline', { fill: 'none', stroke: 'var(--gold)', 'stroke-width': 1.8, 'stroke-dasharray': '5 4', opacity: 0.72, points: fPts.map(p => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ') }))
      }
      cfg.points.forEach((p) => {
        const cx = sx(p.x)
        const cy = sy(p.y)
        const isAlex = p.id === 'alex'
        const g = svgEl('g', {
          class: readout ? 'bt-pt is-interactive' : 'bt-pt',
          'data-pt-id': p.id,
          tabindex: readout ? '0' : null,
          role: readout ? 'button' : null,
          'aria-label': `${p.name} ${cfg.fmtX(p.x)} AA ${p.y}`,
        })
        if (readout && p.id === selId) g.append(svgEl('circle', { cx, cy, r: isAlex ? 13 : 10, fill: 'none', stroke: p.color, 'stroke-width': 2, opacity: 0.5 }))
        if (isAlex) g.append(svgEl('rect', { x: cx - 6.5, y: cy - 6.5, width: 13, height: 13, rx: 2, fill: p.color, stroke: 'var(--surface)', 'stroke-width': 2, transform: `rotate(45 ${cx} ${cy})` }))
        else g.append(svgEl('circle', { cx, cy, r: cfg.compact ? 5.2 : 6, fill: p.color, stroke: 'var(--surface)', 'stroke-width': 1.8 }))
        svg.append(svgEl('text', {
          x: cx + (p.dx ?? 10), y: cy + (p.dy ?? 4), 'text-anchor': p.anchor ?? 'start',
          fill: isAlex ? 'var(--gold-ink)' : 'var(--text)',
          'font-family': isAlex ? 'var(--mono)' : 'var(--interface)',
          'font-size': cfg.compact ? 9.8 : (isAlex ? 11.5 : 10.6), 'font-weight': isAlex ? 700 : 500,
        }, [p.name]))
        if (readout) {
          const showP = () => {
            readout.replaceChildren(
              el('strong', {}, [`${p.name} · ${cfg.fmtX(p.x)} · AA ${p.y}`]),
              el('span', {}, [p.note]),
            )
          }
          const selectP = (restoreFocus) => {
            selId = p.id
            draw()
            if (restoreFocus) host.querySelector(`[data-pt-id="${p.id}"]`)?.focus({ preventScroll: true })
          }
          g.addEventListener('click', () => selectP(false))
          g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectP(true) } })
          g.addEventListener('pointerenter', showP)
          g.addEventListener('focus', showP)
        }
        svg.append(g)
      })
      host.replaceChildren(svg)
      if (readout) {
        const s = cfg.points.find(p => p.id === selId) || cfg.points[0]
        readout.replaceChildren(
          el('strong', {}, [`${s.name} · ${cfg.fmtX(s.x)} · AA ${s.y}`]),
          el('span', {}, [s.note]),
        )
      }
    }
    draw()
  }

  function renderAllCharts() {
    const L = I18N[lang] || I18N.en
    renderScatter('bt-pareto-price', 'bt-pareto-readout', {
      aria: 'Intelligence versus blended price per 1M tokens',
      cornerLabel: L.scenes.frontier.corner,
      xLabel: L.scenes.frontier.xLabel,
      logX: true, xMin: 0.02, xMax: 12, yMin: 15, yMax: 65,
      xTicks: [0.03, 0.1, 0.5, 1, 3, 8], fmtX: v => (v < 1 ? `$${v.toFixed(2)}` : `$${v}`),
      points: [
        { id: 'alex', name: 'Alex', x: 0.0291, y: 24.75, color: COLORS.alex, frontier: true, dx: 0, dy: -13, anchor: 'start', note: 'AA 24.75 (self-evaluated · unverified, 15%/55% public delta over official solo base 24.71) · 275× cheaper than Opus 5.5 · 137× cheaper than Sonnet 5.5 & Sol · 18× cheaper than DeepSeek Flash · 4.6× cheaper than Qwen 4 35B-A3B.' },
        { id: 'qwen', name: 'Qwen 4 35B-A3B', x: 0.135, y: 24.71, color: COLORS.qwen, frontier: false, dx: 0, dy: 17, anchor: 'middle', note: '4.6× pricier per token than Alex (and 32.7 pts behind on strict rules).' },
        { id: 'deepseek', name: 'DeepSeek V4.1 Flash', x: 0.525, y: 29.0, color: COLORS.deepseek, frontier: true, note: '+4.3 pts higher general index at 18× higher token price.' },
        { id: 'step5', name: 'Step 5', x: 1.425, y: 40.4, color: COLORS.other, frontier: true, note: '$1.43/1M (49× Alex price).' },
        { id: 'hydrogen', name: 'Gemini 4 Hydrogen', x: 3.0, y: 54.07, color: COLORS.hydrogen, frontier: true, dx: -11, dy: 4, anchor: 'end', note: '$3.00/1M (103× Alex price).' },
        { id: 'sonnet', name: 'Claude Sonnet 5.5', x: 4.0, y: 50.0, color: COLORS.sonnet, frontier: false, dx: 0, dy: 17, anchor: 'middle', note: '$4.00/1M (137× Alex price).' },
        { id: 'sol', name: 'GPT-6.2 Sol', x: 4.0, y: 56.0, color: COLORS.sol, frontier: true, dx: -10, dy: -8, anchor: 'end', note: '$4.00/1M (137× Alex price).' },
        { id: 'opus', name: 'Claude Opus 5.5', x: 8.0, y: 58.0, color: COLORS.opus, frontier: true, dx: 4, dy: -12, anchor: 'end', note: '$8.00/1M (275× Alex price).' },
      ],
    })
    renderScatter('bt-pareto-cost', null, {
      W: 350, H: 230, compact: true, pad: { top: 20, right: 20, bottom: 28, left: 34 },
      aria: 'Total cost per task', cornerLabel: L.scenes['task-econ'].corners[0],
      logX: true, xMin: 0.08, xMax: 10, yMin: 15, yMax: 66, xTicks: [0.1, 0.5, 1, 3, 6], fmtX: v => `$${v < 1 ? v.toFixed(2) : v}`,
      points: [
        { id: 'alex', name: 'Alex ~$0.12 (est.)', x: 0.12, y: 24.75, color: COLORS.alex, frontier: true, dx: 0, dy: 16, anchor: 'start' },
        { id: 'qwen', name: 'Qwen 4 $0.55', x: 0.55, y: 24.71, color: COLORS.qwen, frontier: false, dx: 0, dy: 16, anchor: 'middle' },
        { id: 'step5', name: 'Step 5', x: 1.48, y: 40.4, color: COLORS.other, frontier: true, dx: 9, dy: 4, anchor: 'start' },
        { id: 'hydrogen', name: 'Hydrogen $3.16', x: 3.16, y: 54.07, color: COLORS.hydrogen, frontier: true, dx: -9, dy: 3, anchor: 'end' },
        { id: 'kimi', name: 'Kimi', x: 3.68, y: 46.55, color: COLORS.other, frontier: false, dx: 8, dy: 4, anchor: 'start' },
        { id: 'neon', name: 'Neon $6.44', x: 6.44, y: 61.55, color: COLORS.opus, frontier: true, dx: -9, dy: 4, anchor: 'end' },
      ],
    })
    renderScatter('bt-pareto-time', null, {
      W: 350, H: 230, compact: true, pad: { top: 20, right: 20, bottom: 28, left: 34 },
      aria: 'Time per task', cornerLabel: L.scenes['task-econ'].corners[1],
      logX: false, xMin: 0, xMax: 40, yMin: 15, yMax: 66, xTicks: [0, 10, 20, 30, 40], fmtX: v => `${v}m`,
      points: [
        { id: 'beam', name: 'Beam', x: 1.6, y: 17.66, color: COLORS.other, frontier: true, dx: 9, dy: 4, anchor: 'start' },
        { id: 'step5', name: 'Step 5', x: 7.7, y: 40.4, color: COLORS.other, frontier: true, dx: 9, dy: 4, anchor: 'start' },
        { id: 'alex', name: 'Alex ~8.5m (est.)', x: 8.5, y: 24.75, color: COLORS.alex, frontier: false, dx: 0, dy: 16, anchor: 'middle' },
        { id: 'qwen', name: 'Qwen 4 15.8m', x: 15.8, y: 24.71, color: COLORS.qwen, frontier: false, dx: 8, dy: 4, anchor: 'start' },
        { id: 'hydrogen', name: 'Hydrogen 15.8m', x: 15.8, y: 54.07, color: COLORS.hydrogen, frontier: true, dx: 9, dy: 3, anchor: 'start' },
        { id: 'neon', name: 'Neon 26.2m', x: 26.2, y: 61.55, color: COLORS.opus, frontier: true, dx: -9, dy: 4, anchor: 'end' },
        { id: 'kimi', name: 'Kimi 36.4m', x: 36.4, y: 46.55, color: COLORS.other, frontier: false, dx: -9, dy: 4, anchor: 'end' },
      ],
    })
  }

  function renderCapabilities() {
    const L = I18N[lang] || I18N.en
    const grid = byId('bt-cap-grid')
    if (!grid) return
    clear(grid)
    CAPABILITIES.forEach((cap, idx) => {
      const copy = L.caps[idx]
      const card = el('article', { className: 'bt-cap-card' }, [
        el('div', { className: 'bt-cap-top' }, [
          el('h3', {}, [copy.title]),
          el('span', { className: cap.early ? 'bt-cap-badge early' : 'bt-cap-badge' }, [cap.badge]),
        ]),
        el('p', { className: 'bt-cap-desc' }, [copy.desc]),
      ])
      const rowH = 17
      const padT = 4
      const W = 320
      const H = padT + cap.rows.length * rowH + 2
      const xStart = 120
      const xEnd = 250
      const svg = svgEl('svg', { class: 'bt-mini-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${copy.title} comparison` })
      cap.rows.forEach((r, i) => {
        const y = padT + i * rowH + 8.5
        svg.append(svgEl('text', { x: xStart - 8, y: y + 3.5, 'text-anchor': 'end', fill: r.alex ? 'var(--gold-ink)' : 'var(--text-muted)', 'font-family': r.alex ? 'var(--mono)' : 'var(--interface)', 'font-size': 10, 'font-weight': r.alex ? 700 : 500 }, [r.name]))
        svg.append(svgEl('line', { x1: xStart, y1: y, x2: xEnd, y2: y, stroke: 'var(--line)', 'stroke-width': 1.4, 'stroke-dasharray': r.v === null ? '3 3' : null }))
        if (r.v !== null) {
          const px = xStart + (r.v / 100) * (xEnd - xStart)
          svg.append(svgEl('line', { x1: xStart, y1: y, x2: px, y2: y, stroke: r.color, 'stroke-width': r.alex ? 2.3 : 1.5, opacity: r.alex ? 0.9 : 0.55 }))
          if (r.alex) svg.append(svgEl('rect', { x: px - 4.2, y: y - 4.2, width: 8.4, height: 8.4, rx: 1.5, fill: r.color, stroke: 'var(--surface)', 'stroke-width': 1.4, transform: `rotate(45 ${px} ${y})` }))
          else svg.append(svgEl('circle', { cx: px, cy: y, r: 3.8, fill: r.color }))
          svg.append(svgEl('text', { x: xEnd + 8, y: y + 3.5, 'text-anchor': 'start', fill: r.alex ? 'var(--gold-ink)' : 'var(--text-muted)', 'font-family': 'var(--mono)', 'font-size': 10, 'font-weight': r.alex ? 700 : 500 }, [`${r.v}%`]))
        } else {
          svg.append(svgEl('text', { x: xEnd + 8, y: y + 3.5, 'text-anchor': 'start', fill: 'var(--gold-ink)', 'font-family': 'var(--mono)', 'font-size': 9.4, 'font-weight': 600 }, [L.sweepingLbl]))
        }
      })
      const tryBtn = el('button', { type: 'button', className: 'bt-try-btn' }, [L.tryMe])
      tryBtn.addEventListener('click', () => {
        grid.querySelectorAll('.bt-cap-card.is-trying').forEach(c => c.classList.remove('is-trying'))
        card.classList.add('is-trying')
        const q = cap.prompts[Math.floor(Math.random() * cap.prompts.length)]
        runLiveChat(q, { ctx: { title: copy.title, snippet: cap.source }, mode: cap.mode, haystack: Boolean(cap.haystack), speakAfter: false })
      })
      card.append(
        el('div', { className: 'bt-mini-comp' }, [svg]),
        el('div', { className: 'bt-cap-foot' }, [
          el('span', { className: 'bt-cap-src' }, [cap.source]),
          tryBtn,
        ]),
      )
      grid.append(card)
    })
  }

  function renderEvolution() {
    evolutionScript = ''
    if (!benchData) return
    const L = I18N[lang]
    const milestones = benchData?.alex_evolution?.milestones || []
    const byDate = new Map()
    for (const m of milestones) {
      if (!m.date || m.status !== 'live_verified') continue
      byDate.set(m.date, {
        iso: m.date,
        label: new Date(`${m.date}T12:00:00Z`).toLocaleDateString(L.localeApi, { month: 'short', day: 'numeric', timeZone: 'UTC' }),
        ifbench: m.ifbench_300_strict_pct ?? null,
        aime: m.aime_2025_pct ?? null,
        gpqa: m.gpqa_diamond_pct ?? null,
        enem: m.ptbr_enem_200_pct ?? null,
        clarity: m.unslop_clarity_pct ?? null,
        // Keep one consistent GPU-matched serving regime across dates (no mixing with batched NVFP4 floor)
        wh: m.wh_per_1m_out ?? null,
      })
    }
    const days = [...byDate.values()].sort((a, b) => a.iso.localeCompare(b.iso))
    if (!days.length) {
      if (stopCards.has('evolution')) renderStopCard(STOP_DEFS.length - 1)
      return
    }
    const latest = days[days.length - 1]
    const prev = days[days.length - 2] || latest
    const GAIN_SPECS = [
      { key: 'ifbench', label: 'IFBench', unit: 'pts', lowerBetter: false },
      { key: 'enem', label: 'ENEM', unit: 'pts', lowerBetter: false },
      { key: 'clarity', label: 'Clarity', unit: 'pts', lowerBetter: false },
      { key: 'aime', label: 'AIME', unit: 'pts', lowerBetter: false },
      { key: 'gpqa', label: 'GPQA', unit: 'pts', lowerBetter: false },
      { key: 'wh', label: 'Energy', unit: 'Wh', lowerBetter: true },
    ]
    const gains = []
    const spokenGains = []
    const pointUnit = lang === 'en' ? 'points in' : lang === 'pt-BR' ? 'pontos em' : 'puntos en'
    for (const gs of GAIN_SPECS) {
      if (latest[gs.key] == null || prev[gs.key] == null) continue
      const diff = latest[gs.key] - prev[gs.key]
      const improved = gs.lowerBetter ? diff < -0.05 : diff > 0.05
      if (improved) {
        gains.push(`${diff > 0 ? '+' : ''}${diff.toFixed(1)} ${gs.unit} ${gs.label}`)
        if (!gs.lowerBetter) {
          const label = gs.key === 'clarity' ? L.scenes.evolution.metrics[2].toLowerCase() : gs.label
          const points = diff.toLocaleString(L.localeApi, { maximumFractionDigits: 1 })
          spokenGains.push(`${points} ${pointUnit} ${label}`)
        }
      }
    }

    const spokenDate = new Date(`${latest.iso}T12:00:00Z`).toLocaleDateString(L.localeApi, {
      month: 'long', day: 'numeric', timeZone: 'UTC',
    })
    const spokenSummary = new Intl.ListFormat(L.localeApi).format(spokenGains.slice(0, 2))
    evolutionScript = TOUR_SCRIPTS[lang].evolution(spokenDate, spokenSummary)
    if (stopCards.has('evolution')) renderStopCard(STOP_DEFS.length - 1)

    const pulseText = byId('bt-hero-pulse-text')
    if (pulseText) {
      pulseText.replaceChildren(
        el('strong', {}, [gains.length ? L.heroPulsePrefix : L.heroPulseSteady]),
        document.createTextNode(gains.length ? ` · ${gains.slice(0, 2).join(' & ')}` : ` · ${latest.label}`),
      )
    }
    const pulseDate = byId('bt-hero-pulse-date')
    if (pulseDate) pulseDate.textContent = `${latest.label} · ${L.heroPulseLive}`
    const heroWake = byId('bt-hero-wake')
    if (heroWake) {
      heroWake.textContent = gains.length
        ? L.heroWakeGains(gains.slice(0, 2).join(' & '), latest.label)
        : L.heroWakeSteady(latest.label)
    }

    const banner = byId('bt-today-banner')
    if (banner) {
      banner.replaceChildren(
        el('div', { className: 'bt-today-left' }, [
          el('span', { className: 'bt-pulse-dot', 'aria-hidden': 'true' }),
          el('span', {}, gains.length
            ? [
                el('strong', {}, [`${L.scenes.evolution.todayYes} ${latest.label}: `]),
                document.createTextNode(gains.join(' & ')),
              ]
            : [
                el('strong', {}, [`${L.scenes.evolution.todaySteady} ${latest.label}`]),
              ]),
        ]),
        el('span', { className: 'bt-today-meta' }, [`${L.scenes.evolution.updated} ${latest.iso}`]),
      )
    }

    const METRICS = [
      { key: 'ifbench', unit: '%', lowerBetter: false },
      { key: 'enem', unit: '%', lowerBetter: false },
      { key: 'clarity', unit: '%', lowerBetter: false },
      { key: 'aime', unit: '%', lowerBetter: false },
      { key: 'wh', unit: ' Wh', lowerBetter: true },
      { key: 'gpqa', unit: '%', lowerBetter: false },
    ]
    const evoGrid = byId('bt-evo-grid')
    if (!evoGrid) return
    clear(evoGrid)
    METRICS.forEach((m, idx) => {
      const pts = days.filter(d => d[m.key] !== null)
      if (!pts.length) return
      const first = pts[0]
      const last = pts[pts.length - 1]
      const before = pts[pts.length - 2] || first
      const totalDiff = last[m.key] - first[m.key]
      const dayDiff = last[m.key] - before[m.key]
      const improved = m.lowerBetter ? dayDiff < -0.05 : dayDiff > 0.05
      const deltaLabel = Math.abs(dayDiff) < 0.05
        ? `${L.scenes.evolution.steady} · ${last.label}`
        : `${dayDiff > 0 ? '+' : ''}${dayDiff.toFixed(1)}${m.unit === '%' ? ' pts' : m.unit}`

      const W = 210
      const H = 52
      const padX = 10
      const padY = 9
      const vals = pts.map(p => p[m.key])
      const minV = Math.min(...vals) - (m.lowerBetter ? 3 : 6)
      const maxV = Math.max(...vals) + (m.lowerBetter ? 3 : 4)
      const sx = i => (pts.length === 1 ? W / 2 : padX + (i / (pts.length - 1)) * (W - 2 * padX))
      const sy = v => padY + (H - 2 * padY) - ((v - minV) / Math.max(1, maxV - minV)) * (H - 2 * padY)
      const svg = svgEl('svg', { class: 'bt-chart-svg', viewBox: `0 0 ${W} ${H}` })
      svg.append(svgEl('polyline', { fill: 'none', stroke: improved ? 'var(--olive)' : 'var(--gold)', 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', points: pts.map((p, i) => `${sx(i).toFixed(1)},${sy(p[m.key]).toFixed(1)}`).join(' ') }))
      pts.forEach((p, i) => svg.append(svgEl('circle', { cx: sx(i), cy: sy(p[m.key]), r: i === pts.length - 1 ? 4.4 : 2.8, fill: i === pts.length - 1 ? (improved ? 'var(--olive)' : 'var(--gold)') : 'var(--text-faint)' })))

      const sinceTxt = Math.abs(totalDiff) >= 0.1
        ? `(${totalDiff > 0 ? '+' : ''}${totalDiff.toFixed(1)} ${L.scenes.evolution.since} ${first.label})`
        : `(${L.scenes.evolution.since} ${first.label})`

      evoGrid.append(el('article', { className: 'bt-evo-card' }, [
        el('div', { className: 'bt-evo-top' }, [
          el('span', { className: 'bt-evo-name' }, [L.scenes.evolution.metrics[idx]]),
          el('span', { className: improved ? 'bt-evo-delta' : 'bt-evo-delta flat' }, [deltaLabel]),
        ]),
        el('div', { className: 'bt-evo-big' }, [
          `${last[m.key].toFixed(1)}${m.unit}`,
          el('small', {}, [` ${sinceTxt}`]),
        ]),
        svg,
        el('div', { className: 'bt-evo-dates' }, [el('span', {}, [first.label]), el('span', {}, [last.label])]),
      ]))
    })
  }

  // 7. Full-Page Language Application (EN / PT-BR / ES)
  function applyLanguage(nextLang) {
    lang = I18N[nextLang] ? nextLang : 'en'
    const L = I18N[lang]
    document.documentElement.lang = lang
    try { localStorage.setItem(LANG_KEY, lang) } catch { /* ignore */ }

    document.querySelectorAll('.bt-flag-btn[data-set-lang]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.setLang === lang))
    })

    const isDay = document.documentElement.dataset.theme === 'day'
    const themeLbl = byId('theme-switch-label')
    if (themeLbl) themeLbl.textContent = isDay ? L.night : L.day

    const heroH1 = byId('bt-hero-title')
    if (heroH1) heroH1.replaceChildren(document.createTextNode(L.heroTitlePre), el('br'), el('i', {}, [L.heroTitleAccent]))
    const heroLead = byId('bt-hero-lead')
    if (heroLead) heroLead.textContent = L.heroLead
    const heroHint = byId('bt-hero-hint')
    if (heroHint) heroHint.textContent = L.heroHint
    const heroWake = byId('bt-hero-wake')
    if (heroWake) heroWake.textContent = L.heroWakeDefault
    const heroPlay = byId('bt-hero-play')
    if (heroPlay) heroPlay.replaceChildren(makePlayIcon(false), el('span', {}, [L.heroPlay]))
    const scrollHint = byId('bt-scroll-hint')
    if (scrollHint) scrollHint.textContent = L.heroScroll
    const kicker = byId('bt-sidebar-kicker')
    if (kicker) kicker.textContent = L.sidebarKicker
    setAutoTour(autoTour)

    navUl.querySelectorAll('.bt-chapter-label').forEach((sp, i) => {
      if (L.stops[i]) sp.textContent = L.stops[i]
    })

    for (const [id, copy] of Object.entries(L.scenes)) {
      const sec = document.querySelector(`.bt-scene[data-scene="${id}"]`)
      if (!sec) continue
      const eb = sec.querySelector('.bt-eyebrow')
      if (eb) eb.textContent = copy.eyebrow
      const h2 = sec.querySelector('h2')
      if (h2) h2.replaceChildren(document.createTextNode(copy.h2Pre), el('i', {}, [copy.h2Accent]))
      const sub = sec.querySelector('.bt-scene-sub')
      if (sub) sub.textContent = copy.sub
      if (copy.subTitles) {
        sec.querySelectorAll('.bt-sub-title').forEach((n, i) => { if (copy.subTitles[i]) n.textContent = copy.subTitles[i] })
        sec.querySelectorAll('.bt-sub-note').forEach((n, i) => { if (copy.subNotes[i]) n.textContent = copy.subNotes[i] })
      }
      if (copy.kpis) {
        sec.querySelectorAll('.bt-mini-kpi span').forEach((n, i) => { if (copy.kpis[i]) n.textContent = copy.kpis[i] })
      }
      if (copy.fp) {
        sec.querySelectorAll('.bt-fp-card').forEach((card, i) => {
          const f = copy.fp[i]
          if (!f) return
          const tg = card.querySelector('.bt-fp-tag')
          const vl = card.querySelector('.bt-fp-val')
          const ds = card.querySelector('.bt-fp-desc')
          const vsL = card.querySelector('.bt-fp-vs span')
          const vsR = card.querySelector('.bt-fp-vs strong')
          if (tg) tg.textContent = f.tag
          if (vl) vl.replaceChildren(el('em', {}, [f.em]), document.createTextNode(f.rest))
          if (ds) ds.textContent = f.desc
          if (vsL) vsL.textContent = f.vsL
          if (vsR) vsR.textContent = f.vsR
        })
      }
    }

    const silCloud = byId('bt-sil-cloud-lbl')
    const silAlex = byId('bt-sil-alex-lbl')
    const silAxis = byId('bt-sil-axis-lbl')
    if (silCloud) silCloud.textContent = L.scenes.silicon.cloudLbl
    if (silAlex) silAlex.textContent = L.scenes.silicon.alexLbl
    if (silAxis) silAxis.textContent = L.scenes.silicon.axisLbl
    const enTitle = byId('bt-en-bar-title')
    const enFoot = byId('bt-en-grid-foot')
    if (enTitle) enTitle.textContent = L.scenes.energy.barTitle
    if (enFoot) enFoot.textContent = L.scenes.energy.gridFoot

    const inp = byId('bt-input')
    if (inp) inp.placeholder = L.inputPlaceholder
    const tryLbl = byId('bt-try-task-label')
    if (tryLbl) tryLbl.textContent = L.tryTask
    const footSum = byId('bt-drawer-summary')
    if (footSum) footSum.textContent = L.footerSummary

    if (currentStopIdx >= 0) {
      const st = STOP_DEFS[currentStopIdx]
      alexPet.setWhisper(L.whisperOn(st.num, L.stops[currentStopIdx]))
    } else {
      alexPet.setWhisper(L.whisperIdle)
    }

    renderAllCharts()
    renderCapabilities()
    renderEvolution()
  }

  // 8. Wire Interactive Controls
  document.querySelectorAll('.bt-flag-btn[data-set-lang]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextLang = btn.dataset.setLang
      if (nextLang === lang) return
      setAutoTour(false)
      activeSeq += 1
      window.clearTimeout(narrateDebounce)
      stopAudio()
      lastStopKey = ''
      applyLanguage(nextLang)
      STOP_DEFS.forEach((stop, idx) => {
        if (stopCards.has(stop.id)) renderStopCard(idx)
      })
      if (currentStopIdx >= 0 && voiceEnabled && !chatInFlight) {
        narrateStop(STOP_DEFS[currentStopIdx].id, { forceSpeak: true })
      }
    })
  })
  const syncThemeLabel = () => {
    const L = I18N[lang] || I18N.en
    const isDay = document.documentElement.dataset.theme === 'day'
    const themeLbl = byId('theme-switch-label')
    if (themeLbl) themeLbl.textContent = isDay ? L.night : L.day
  }
  new MutationObserver(syncThemeLabel).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  const toggleVoice = () => {
    voiceEnabled = !voiceEnabled
    syncVoiceUI()
    if (voiceEnabled) narrateStop(STOP_DEFS[Math.max(0, currentStopIdx)].id, { forceSpeak: true })
    else {
      setAutoTour(false)
      window.clearTimeout(narrateDebounce)
      stopAudio()
    }
  }
  voiceBtn?.addEventListener('click', toggleVoice)
  stopVoiceBtn?.addEventListener('click', () => {
    setAutoTour(false)
    activeSeq += 1
    window.clearTimeout(narrateDebounce)
    stopAudio()
  })
  byId('bt-alex-perch')?.addEventListener('click', () => {
    alexPet.touch()
    alexPet.setExpression('pleased')
    voiceEnabled = true
    syncVoiceUI()
    narrateStop(STOP_DEFS[Math.max(0, currentStopIdx)].id, { forceSpeak: true })
  })
  byId('bt-hero-play')?.addEventListener('click', () => {
    voiceEnabled = true
    syncVoiceUI()
    lastStopKey = ''
    setAutoTour(true)
    enteredStageOnce = true
    jumpToStop(0, { autoNext: true })
  })
  const wakeHero = () => {
    voiceEnabled = true
    syncVoiceUI()
    enteredStageOnce = true
    jumpToStop(0, { autoNext: false })
  }
  byId('bt-hero-orb')?.addEventListener('click', wakeHero)
  byId('bt-hero-pulse')?.addEventListener('click', wakeHero)
  byId('bt-auto-btn')?.addEventListener('click', () => {
    if (autoTour) { setAutoTour(false); stopAudio() }
    else {
      voiceEnabled = true
      syncVoiceUI()
      setAutoTour(true)
      narrateStop(STOP_DEFS[Math.max(0, currentStopIdx)].id, { forceSpeak: true, autoNext: true })
    }
  })
  byId('bt-quick-try')?.addEventListener('click', () => {
    const idx = Math.floor(Math.random() * CAPABILITIES.length)
    const cap = CAPABILITIES[idx]
    const copy = (I18N[lang] || I18N.en).caps[idx]
    const q = cap.prompts[Math.floor(Math.random() * cap.prompts.length)]
    runLiveChat(q, { ctx: { title: copy.title, snippet: cap.source }, mode: cap.mode, haystack: Boolean(cap.haystack), speakAfter: false })
  })
  byId('bt-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault()
    if (chatInFlight) return
    const inp = byId('bt-input')
    const q = inp?.value.trim() || ''
    if (!q) return
    inp.value = ''
    runLiveChat(q, { mode: 'think', speakAfter: true })
  })

  applyLanguage(lang)
  syncVoiceUI()
  syncSceneInert()
  onScroll()

  // Load bundled alex-bench.json immediately + silently hydrate live metrics on HTTPS via mountRefresh
  await mountRefresh(
    async fresh => loadAlexBench(fresh),
    loaded => {
      benchData = loaded
      renderEvolution()
    },
    loaded => `Alex-Bench v2.0 · receipts updated ${String(loaded?.updated_at_utc ?? '').slice(0, 10) || 'today'}`,
    {
      alertId: 'benchmarks-status',
      bundledTimestamp: loaded => loaded?.updated_at_utc ?? null,
      hydrateSpecs: { feed: 'alex-bench', valid: isAlexBench },
    },
  )

  // Deep link support: #context-tax -> Stop 04 Silicon, #knowledge-areas -> Stop 03 Real Skills
  const handleHash = () => {
    if (window.location.hash === '#context-tax') {
      enteredStageOnce = true
      jumpToStop(3, { autoNext: false, instant: true })
    } else if (window.location.hash === '#knowledge-areas') {
      enteredStageOnce = true
      jumpToStop(2, { autoNext: false, instant: true })
    }
  }
  handleHash()
  window.addEventListener('hashchange', handleHash)
}

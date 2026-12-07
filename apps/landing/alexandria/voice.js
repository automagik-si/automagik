// Voice for the hero chat: the browser's own speech recognition for what the visitor says, a Web
// Audio analyser on the microphone for the orb's pulse, and the browser's speech synthesis for
// Alex's replies. Everything here is feature-detected and nothing throws: a browser without a
// speech API gets a plain sentence saying so (hero-chat.js shows it) and the chat stays usable.
// Nothing is recorded or kept: the analyser reads a level, and the recogniser hands back text.

export const VOICE_LANGS = Object.freeze([
  Object.freeze({ id: 'en-US', label: 'EN', name: 'English' }),
  Object.freeze({ id: 'pt-BR', label: 'PT-BR', name: 'Português (Brasil)' }),
])

// Brazilian Portuguese for a browser set to Portuguese, English for every other.
export const defaultLang = language => (/^pt\b/i.test(String(language ?? '')) ? 'pt-BR' : 'en-US')

export function voiceSupport(scope = globalThis) {
  return {
    recognition: typeof (scope.SpeechRecognition ?? scope.webkitSpeechRecognition) === 'function',
    synthesis: typeof scope.speechSynthesis?.speak === 'function' && typeof scope.SpeechSynthesisUtterance === 'function',
    microphone: typeof scope.navigator?.mediaDevices?.getUserMedia === 'function'
      && typeof (scope.AudioContext ?? scope.webkitAudioContext) === 'function',
  }
}

// What to say for each way the recogniser or the microphone can fail.
export const VOICE_ERRORS = Object.freeze({
  unsupported: 'Voice needs your browser’s speech recognition, which this browser does not have. You can still type, or attach an image.',
  'not-allowed': 'The microphone is blocked for this page. Allow it in your browser’s site settings to talk to Alex.',
  'service-not-allowed': 'This browser does not allow speech recognition here. You can still type, or attach an image.',
  'audio-capture': 'No microphone was found.',
  network: 'Your browser’s speech service could not be reached. You can still type.',
  'language-not-supported': 'Your browser’s speech recognition does not have this language.',
})

export const voiceError = code => VOICE_ERRORS[code] ?? 'Voice input stopped unexpectedly. You can still type.'

// The loudness of one analyser frame (unsigned bytes centred on 128), as 0 to 1. Speech at a
// normal distance lands around 0.3 to 0.8.
export function rmsLevel(bytes) {
  if (!bytes?.length) return 0
  let sum = 0
  for (let index = 0; index < bytes.length; index += 1) {
    const sample = (bytes[index] - 128) / 128
    sum += sample * sample
  }
  return Math.min(1, Math.sqrt(sum / bytes.length) * 3.2)
}

// Decides when the visitor has started talking over Alex. For the first `learnMs` of a spoken
// reply it only learns how loud Alex's own voice is at the microphone; after that, a level well
// above that floor, held for `holdMs`, is a barge-in. feed() returns true once, at that moment.
export function makeBargeIn({ learnMs = 450, holdMs = 240, min = 0.2, ratio = 2.2 } = {}) {
  let heard = 0, floor = 0, held = 0, fired = false
  return {
    reset() {
      heard = 0
      floor = 0
      held = 0
      fired = false
    },
    feed(level, dtMs) {
      if (fired || !Number.isFinite(level) || !Number.isFinite(dtMs) || dtMs <= 0) return false
      if (heard < learnMs) {
        heard += dtMs
        floor = Math.max(floor, level)
        return false
      }
      held = level > Math.max(min, floor * ratio) ? held + dtMs : 0
      if (held < holdMs) return false
      fired = true
      return true
    },
  }
}

// A streaming reply, cut into sentences that can be spoken as they arrive. Code blocks are not
// read out, and markdown marks are dropped. Returns the finished sentences and the unfinished
// rest; with `final` the rest is spoken too.
export function speechChunks(buffer, final = false) {
  let text = String(buffer ?? '')
  // An open code fence waits for its end (or for the end of the reply).
  const fences = text.match(/```/g)?.length ?? 0
  let held = ''
  if (fences % 2 === 1) {
    const open = text.lastIndexOf('```')
    held = final ? '' : text.slice(open)
    text = text.slice(0, open)
  }
  text = text.replace(/```[\s\S]*?```/g, ' ')
    // A list's marker goes before the sentences are cut, so "2. two" is not read as "2." and "two".
    .replace(/^[ \t]*(?:#{1,6}|[-*•]|\d+[.)])[ \t]+/gm, '')
  const say = []
  let rest = text
  for (;;) {
    const cut = rest.match(/^([\s\S]*?(?:[.!?…]+["’”)\]]*(?=\s)|\n+))/)
    if (!cut) break
    say.push(cut[1])
    rest = rest.slice(cut[1].length)
  }
  if (final && rest.trim()) {
    say.push(rest)
    rest = ''
  }
  const clean = sentence => sentence
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/^\s*(?:#{1,6}|[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return { say: say.map(clean).filter(sentence => /[\p{L}\p{N}]/u.test(sentence)), rest: rest + held }
}

// The synthesiser's voice for a language: an exact match first, then the same language.
export function pickVoice(voices, lang) {
  const list = Array.isArray(voices) ? voices : []
  const wanted = String(lang ?? '').toLowerCase()
  const same = voice => String(voice?.lang ?? '').replace('_', '-').toLowerCase()
  return list.find(voice => same(voice) === wanted && voice.default)
    ?? list.find(voice => same(voice) === wanted)
    ?? list.find(voice => same(voice).split('-')[0] === wanted.split('-')[0])
    ?? null
}

// The voice controller. `on` holds the callbacks: state(name) with 'off', 'listening' or
// 'speaking'; interim(text) and final(text) for what was heard; error(code); bargeIn() when the
// visitor talks over Alex; spoken() when the queue of sentences has been said.
export function createVoice(on = {}, scope = globalThis) {
  const support = voiceSupport(scope)
  const Recognition = scope.SpeechRecognition ?? scope.webkitSpeechRecognition
  const call = (name, ...args) => {
    try {
      on[name]?.(...args)
    } catch {
      // A callback's own failure never stops the voice.
    }
  }
  let recognition = null, listening = false, wanted = false
  let stream = null, audio = null, analyser = null, samples = null, meter = 0
  let speaking = 0, envelope = 0, spokeAt = 0
  // Counts the times speech was cut off, so a cancelled sentence's late end event is ignored.
  let cuts = 0
  const barge = makeBargeIn()
  let bargeTimer = 0, lastFeed = 0

  const state = () => call('state', speaking > 0 ? 'speaking' : listening ? 'listening' : 'off')

  // The microphone's level. Opening it is best effort: speech recognition has its own capture,
  // so a refusal here only means the orb does not pulse.
  async function openMeter() {
    if (analyser || !support.microphone) return Boolean(analyser)
    try {
      stream = await scope.navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      const Context = scope.AudioContext ?? scope.webkitAudioContext
      audio = new Context()
      const source = audio.createMediaStreamSource(stream)
      analyser = audio.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.5
      source.connect(analyser)
      samples = new Uint8Array(analyser.fftSize)
      if (audio.state === 'suspended') await audio.resume().catch(() => {})
      // The visitor turned voice off while the permission prompt was open.
      if (!wanted) closeMeter()
      return Boolean(analyser)
    } catch {
      closeMeter()
      return false
    }
  }

  function closeMeter() {
    try {
      for (const track of stream?.getTracks?.() ?? []) track.stop()
      audio?.close?.().catch?.(() => {})
    } catch {
      // Already closed.
    }
    stream = null
    audio = null
    analyser = null
    samples = null
    meter = 0
  }

  function micLevel() {
    if (!analyser || !samples) return 0
    try {
      analyser.getByteTimeDomainData(samples)
      meter = rmsLevel(samples)
    } catch {
      meter = 0
    }
    return meter
  }

  function stopBargeWatch() {
    if (bargeTimer) scope.clearInterval(bargeTimer)
    bargeTimer = 0
  }

  // While Alex speaks, the microphone is watched for the visitor's voice.
  function startBargeWatch() {
    stopBargeWatch()
    if (!analyser) return
    barge.reset()
    lastFeed = scope.performance?.now?.() ?? Date.now()
    bargeTimer = scope.setInterval(() => {
      const now = scope.performance?.now?.() ?? Date.now()
      const dt = now - lastFeed
      lastFeed = now
      if (speaking > 0 && barge.feed(micLevel(), dt)) {
        stopBargeWatch()
        call('bargeIn')
      }
    }, 60)
  }

  function startRecognition(lang) {
    if (!support.recognition) {
      call('error', 'unsupported')
      return false
    }
    try {
      recognition?.abort?.()
    } catch {
      // The old recogniser was already stopped.
    }
    try {
      const heard = new Recognition()
      recognition = heard
      heard.lang = lang
      heard.continuous = false
      heard.interimResults = true
      heard.maxAlternatives = 1
      let finished = ''
      heard.onresult = event => {
        if (recognition !== heard) return
        let interim = ''
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          const result = event.results[index]
          const text = result?.[0]?.transcript ?? ''
          if (result.isFinal) finished += text
          else interim += text
        }
        if (interim) call('interim', `${finished}${interim}`.trim())
      }
      heard.onerror = event => {
        if (recognition !== heard) return
        // Silence and a deliberate stop are not failures.
        if (event.error === 'no-speech' || event.error === 'aborted') return
        wanted = false
        call('error', String(event.error ?? 'unknown'))
      }
      heard.onend = () => {
        if (recognition !== heard) return
        recognition = null
        listening = false
        state()
        const text = finished.trim()
        if (text) call('final', text)
        else call('silence')
      }
      heard.start()
      listening = true
      state()
      return true
    } catch {
      recognition = null
      listening = false
      state()
      call('error', 'unknown')
      return false
    }
  }

  return {
    support,
    get listening() { return listening },
    get speaking() { return speaking > 0 },
    // The level the orb shows: the microphone while listening, and a pulse on each spoken word
    // while Alex speaks (the synthesiser gives no audio to measure).
    level() {
      if (speaking > 0) {
        const age = ((scope.performance?.now?.() ?? Date.now()) - spokeAt) / 1000
        return Math.min(1, 0.22 + envelope * Math.exp(-age * 5) + 0.12 * Math.abs(Math.sin(age * 17)))
      }
      return listening ? micLevel() : 0
    },
    // Starts hearing one utterance in `lang`. Resolves true when the recogniser started.
    async listen(lang) {
      wanted = true
      this.cancelSpeech()
      const started = startRecognition(lang)
      if (started) openMeter()
      else wanted = false
      return started
    },
    stopListening() {
      try {
        recognition?.stop?.()
      } catch {
        // Not started.
      }
    },
    // Says `text` in `lang`, after whatever is already queued.
    speak(text, lang) {
      if (!support.synthesis || !String(text ?? '').trim()) return false
      try {
        const utterance = new scope.SpeechSynthesisUtterance(String(text))
        utterance.lang = lang
        const voice = pickVoice(scope.speechSynthesis.getVoices?.(), lang)
        if (voice) utterance.voice = voice
        utterance.rate = 1.05
        const mark = () => {
          envelope = 0.7
          spokeAt = scope.performance?.now?.() ?? Date.now()
        }
        utterance.onstart = mark
        utterance.onboundary = mark
        const born = cuts
        const ended = () => {
          if (utterance.done) return
          utterance.done = true
          if (born !== cuts) return
          speaking = Math.max(0, speaking - 1)
          if (speaking === 0) {
            stopBargeWatch()
            state()
            call('spoken')
          }
        }
        utterance.onend = ended
        utterance.onerror = ended
        speaking += 1
        mark()
        if (speaking === 1) {
          state()
          startBargeWatch()
        }
        scope.speechSynthesis.speak(utterance)
        return true
      } catch {
        return false
      }
    },
    // Stops Alex's voice at once. The queued sentences are dropped.
    cancelSpeech() {
      stopBargeWatch()
      const was = speaking > 0
      speaking = 0
      cuts += 1
      try {
        if (support.synthesis) scope.speechSynthesis.cancel()
      } catch {
        // Nothing was being said.
      }
      if (was) state()
    },
    // Turns everything off and lets the microphone go.
    stop() {
      wanted = false
      this.cancelSpeech()
      const heard = recognition
      recognition = null
      try {
        heard?.abort?.()
      } catch {
        // Not started.
      }
      listening = false
      closeMeter()
      state()
    },
  }
}

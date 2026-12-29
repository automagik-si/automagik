/* Automagik ID: the sign-in, allow-access, connect-a-device and signed-in pages. One small
   same-origin script, no build
   step. It follows apps/id/PAGES-CONTRACT.md: it calls only that contract's endpoints, keeps
   nothing in browser storage, writes nothing to the console and shows only its own words,
   never text or HTML that came back from a failed call. */
(() => {
  'use strict';

  // Never inside a frame: an Allow button must not be clickable through someone else's page.
  if (window.top !== window.self) { document.documentElement.hidden = true; return; }

  // The provider's query exactly as it arrived. It is read here and sent back whole; it is
  // never edited, sorted or rebuilt, and nothing in it is trusted for display.
  const page = document.body.dataset.page;
  const { t, speak: changeLanguage } = window.idWords;
  const oauthQuery = window.location.search.slice(1);
  const asked = new URLSearchParams(oauthQuery);
  const clientId = asked.get('client_id') || '';
  const prompts = (asked.get('prompt') || '').split(' ').filter(Boolean);
  // A standalone sign-in can return to the account or device page, with at most a device code.
  const named = [...asked.keys()];
  const returnOnly = named.length > 0 && named.every(key => key === 'return_to');
  const back = returnOnly && asked.getAll('return_to').length === 1 ? asked.get('return_to') : '';
  const returnTo = page === 'sign-in' && /^\/device(?:\?user_code=[A-Za-z0-9-]{1,32})?$/.test(back) ? back : '';
  const toAccount = page === 'sign-in' && back === '/account';
  const hasRequest = oauthQuery !== '' && !returnOnly;
  const mustCreate = prompts.includes('create');
  const mustBeFresh = prompts.includes('login') || asked.has('max_age');

  // Admission tickets arrive in the fragment. Keep them in memory and send them only in a header.
  const TICKET_HEADER = 'X-Automagik-Admission';
  let ticket = '';
  let recoveryLink = false;
  let recoveryTicket = '';
  let googleError = '';
  if (page === 'sign-in' && window.location.hash) {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    recoveryLink = fragment.has('recover');
    googleError = fragment.get('google_error') || '';
    const given = fragment.get(recoveryLink ? 'recover' : 'ticket') || '';
    if (/^[A-Za-z0-9_.-]{1,4096}$/.test(given)) {
      if (!recoveryLink) ticket = given;
      else if (!fragment.has('ticket') && fragment.getAll('recover').length === 1) recoveryTicket = given;
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  // The page's words, in its language (i18n.js). `T` is made again when the language changes.
  const words = () => ({
    moment: t('One moment…'),
    passkey: t('A passkey is your fingerprint, face or screen lock. No password.'),
    prompt: t('Follow the prompt on your device.'),
    promptSave: t('Follow the prompt to save your passkey.'),
    waiting: t('Waiting for your passkey…'),
    checking: t('Checking…'),
    cancelled: t('Cancelled. Try again whenever you’re ready.'),
    failedUse: t('That passkey didn’t work here. Try again, or create a new one.'),
    failedSave: t('The passkey wasn’t saved. Try again.'),
    already: t('This device already has your passkey. Use it to continue.'),
    cannot: t('This device can’t make a passkey here. Try another one.'),
    unsupported: t('This browser can’t use passkeys.'),
    unsupportedNote: t('Open this page in an up-to-date Safari, Chrome, Edge or Firefox.'),
    unsupportedWhatsApp: t('This browser can’t use passkeys. Use WhatsApp.'),
    invite: t('New accounts need an invitation. Open the link from yours.'),
    inviteBad: t('That invitation isn’t valid or has run out. Ask for a new one.'),
    inviteUsed: t('That invitation was already used. Sign in instead.'),
    recover: t('Save a new passkey. This signs your account out on all devices.'),
    recoverBad: t('This recovery link isn’t valid or has expired.'),
    recoverUsed: t('This recovery link was already used.'),
    recoverNote: t('Ask Automagik support for a new recovery link if you still can’t sign in.'),
    recovered: t('New passkey saved. Use it to sign in again.'),
    waInvite: t('This number has no account yet. New accounts need an invitation.'),
    saved: t('Passkey saved. You’re in!'),
    in: t('You’re in!'),
    here: t('You’re already signed in on this browser.'),
    again: t('Please sign in again.'),
    signedOut: t('Signed out.'),
    back: name => t('Taking you back to {name}…', { name }),
    backPlain: t('Taking you back…'),
    returned: name => t('All set. You can go back to {name}.', { name }),
    close: t('You can close this page.'),
    useWhatsApp: t('Use WhatsApp'),
    startAgain: t('Start again'),
    waStarting: t('Getting your message ready…'),
    waStart: t('Starting…'),
    waOpen: t('Open WhatsApp and press send. I’ll wait right here.'),
    waScan: t('Scan the code with your phone, then press send in WhatsApp. I’ll wait right here.'),
    waStepOpen: t('Open WhatsApp with the button below.'),
    waStepScan: t('Scan the code with your phone’s camera.'),
    waOpenHere: t('Open WhatsApp on this computer'),
    waLeft: time => t('Waiting for your message · {time}', { time }),
    waStill: t('Waiting for your message…'),
    waSlow: t('Checking a little slower for a moment.'),
    waExpired: t('That code ran out. Start again for a new one.'),
    rate: t('Too many tries. Take a short break.'),
    tryIn: left => t('Try again in {seconds} s', { seconds: left }),
    offline: t('Can’t reach Automagik. Check your connection.'),
    broken: t('Something went wrong on our side.'),
    expiredTitle: t('This link has expired'),
    expired: t('Let’s start over.'),
    expiredNote: t('Go back to the app you came from and start again.'),
    trust: name => t('{name} never sees your passkey.', { name }),
    allowing: t('Allowing…'),
    cancelling: t('Cancelling…'),
    allowed: [t('Allowed'), t('Done!')],
    refused: [t('Cancelled'), t('No problem.')],
    timedOut: t('Your sign-in timed out.'),
    notAllowed: t('This account can’t allow that.'),
    notAllowedNote: name => t('Go back to {name} and try another account.', { name }),
    scopes: {
      openid: [t('Know it’s you'), t('Your Automagik ID')],
      profile: [t('See your profile'), t('Your name and picture')],
      offline_access: [t('Stay connected'), t('Keeps working while you’re away')],
      'omni:attachments:read': [t('See your Omni connections'), t('Check which Omni instances are attached')],
      'omni:attachments:write': [t('Attach or detach an Omni'), t('Start or cancel Omni pairing sessions')],
      'alex:chat:read': [t('Read Alex chats'), t('View chat threads and message history')],
      'alex:identity:read': [t('Read Alex identity'), t('View Alex instance identity and profile settings')],
      'alex:jobs:read': [t('Read Alex jobs'), t('View background job status and history')],
      'alex:mounts:read': [t('Read Alex mounts'), t('View configured workspace and data mounts')],
      'alex:telemetry:read': [t('Read Alex telemetry'), t('View instance telemetry and health metrics')],
      'alex:telemetry:voice:read': [t('Read voice telemetry'), t('View voice session telemetry and metrics')],
      'alex:telemetry:waves:read': [t('Read waves telemetry'), t('View waves telemetry and stream metrics')],
      'alex:boletim:build': [t('Build Alex bulletins'), t('Generate and compile bulletin outputs')],
      'alex:boletim:read': [t('Read Alex bulletins'), t('View generated bulletins and drafts')],
      'alex:boletim:review': [t('Review Alex bulletins'), t('Submit bulletin reviews and approvals')],
      'alex:chat:cancel': [t('Cancel Alex chats'), t('Stop active chat responses and runs')],
      'alex:chat:send': [t('Send Alex messages'), t('Send prompts and messages to Alex')],
      'alex:datasets:read': [t('Read Alex datasets'), t('View training and evaluation datasets')],
      'alex:datasets:write': [t('Write Alex datasets'), t('Create or update dataset entries')],
      'alex:guard:propose': [t('Propose guard changes'), t('Submit safety and guard policy proposals')],
      'alex:guard:read': [t('Read Alex guards'), t('View safety guard rules and evaluations')],
      'alex:identity:preview': [t('Preview Alex identity'), t('Preview pending identity configuration changes')],
      'alex:jobs:cancel': [t('Cancel Alex jobs'), t('Stop running background jobs')],
      'alex:judge:read': [t('Read Alex judge runs'), t('View evaluation judge scores and results')],
      'alex:judge:run': [t('Run Alex judge'), t('Execute evaluation judge runs')],
      'alex:labels:read': [t('Read Alex labels'), t('View dataset and run labels')],
      'alex:labels:write': [t('Write Alex labels'), t('Create or update dataset and run labels')],
      'alex:ontology:read': [t('Read Alex ontology'), t('View ontology definitions and schemas')],
      'alex:ontology:write': [t('Write Alex ontology'), t('Create or update ontology definitions')],
      'alex:simworld:read': [t('Read SimWorld runs'), t('View simulation worlds and run results')],
      'alex:simworld:run': [t('Run SimWorld simulations'), t('Start and execute simulation runs')],
      'alex:deploy:apply': [t('Apply Alex deployments (privileged)'), t('Apply deployment changes to this Alex instance')],
      'alex:deploy:plan': [t('Plan Alex deployments (privileged)'), t('Generate deployment plans for this Alex instance')],
      'alex:deploy:read': [t('Read Alex deployments (privileged)'), t('Inspect deployment state and manifests')],
      'alex:deploy:rollback': [t('Rollback Alex deployments (privileged)'), t('Roll back this Alex instance to an earlier release')],
      'alex:fleet:control': [t('Control Alex fleet (privileged)'), t('Start, stop, or reconfigure fleet nodes')],
      'alex:fleet:read': [t('Read Alex fleet (privileged)'), t('Inspect fleet topology and node status')],
      'alex:guard:write': [t('Write Alex guards (privileged)'), t('Modify active safety and guard policies')],
      'alex:identity:write': [t('Write Alex identity (privileged)'), t('Modify Alex instance identity configuration')],
      'alex:mounts:write': [t('Write Alex mounts (privileged)'), t('Attach, modify, or remove workspace mounts')],
    },
    otherScope: t('Other access this app asks for'),
    claims: t('Extra details'),
    // Connect a device (RFC 8628) and the loopback sign-in's last page.
    deviceEnter: t('Enter the code your terminal shows.'),
    deviceType: t('Type the code from your terminal, like ABCD-EFGH.'),
    deviceWrong: t('That code isn’t right. Check your terminal and try again.'),
    deviceTrust: name => t('Allow {name} only if you started it and the code matches.', { name }),
    deviceCode: code => t('Code {code}', { code }),
    deviceSignIn: t('Sign in with your passkey first.'),
    devicePasskey: t('Use your passkey to connect the device.'),
    deviceDone: name => t('You’re signed in to {name} — you can close this tab and return to your terminal.', { name }),
    deviceRefused: t('Nothing was connected. You can close this tab.'),
    deviceUsedTitle: t('This code was used'),
    deviceUsed: t('That code was already answered.'),
    deviceExpiredTitle: t('This code has expired'),
    deviceExpired: t('That code ran out.'),
    deviceAgain: t('Start the sign-in again in your terminal for a new code.'),
    deviceOther: t('That code belongs to another account.'),
    deviceOtherNote: t('Sign in with the account that started it, or start again in your terminal.'),
    toDevice: t('Taking you back to your device…'),
    resource: name => t('Use {name}', { name }),
    resourceNote: t('Its requests carry your Automagik ID'),
    signedInAs: name => t('Signed in as {name}', { name }),
    signedInId: t('Signed in with Automagik ID'),
    closeTab: t('You can close this tab and return to your terminal.'),
    allSet: t('All set!'),
  });
  let T = words();
  // The signed-in person's own language, or the browser's when they chose none or signed out.
  function speak(user) { if (changeLanguage(user?.locale)) T = words(); }

  const $ = id => document.getElementById(id);
  const scene = $('scene');
  const pet = $('pet');
  const bubble = $('say');
  const card = $('card');
  let product = '';
  let acting = false;

  // ---- The hosts: who speaks, the face they make and what they say -------------------
  function mood(name) {
    if (scene.dataset.mood === name) return;
    scene.dataset.mood = name;
    pet.classList.remove('start');
    void pet.offsetWidth;
    pet.classList.add('start');
  }
  pet.addEventListener('animationend', () => pet.classList.remove('start'));
  function who(name) { if (scene.dataset.who !== name) scene.dataset.who = name; }
  function say(text, tone) {
    bubble.textContent = text;
    if (tone) bubble.dataset.tone = tone; else delete bubble.dataset.tone;
    bubble.classList.remove('pop');
    void bubble.offsetWidth;
    bubble.classList.add('pop');
  }
  function title(lead, name) {
    $('lead').textContent = lead;
    $('product').textContent = name || '';
    $('product').hidden = !name;
  }
  function show(view, focus) {
    if (page === 'sign-in') {
      card.closest('.column').dataset.screen = view === 'passkey' ? 'passkey' : 'signin';
      if (view !== 'going' && view !== 'done') resetSaved();
    }
    for (const part of card.querySelectorAll('[data-view]')) part.hidden = part.dataset.view !== view;
    card.setAttribute('aria-busy', view === 'loading' ? 'true' : 'false');
    const google = $('google-offer');
    if (google) {
      if (view === 'passkey') $('stuck-toggle').parentElement.before(google);
      else $('google-slot').after(google);
      google.hidden = !googleOn || !!returnTo || !['passkey', 'offer', 'google'].includes(view);
    }
    if (focus) focus.focus({ preventScroll: true });
  }

  // ---- Calls: same origin, JSON, cookies the page never reads ------------------------
  function problem(kind, more) { return Object.assign(new Error(kind), { kind }, more); }
  function retryAfter(response) {
    const seconds = Number(response.headers.get('X-Retry-After') || response.headers.get('Retry-After'));
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 30;
  }
  async function call(path, body, extra) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 20000);
    let response;
    let text;
    try {
      response = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'manual',
        signal: abort.signal,
        headers: { Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      text = await response.text();
    } catch {
      throw problem('network');
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 429) throw problem('rate', { wait: retryAfter(response) });
    let data = null;
    let readable = true;
    try { data = text ? JSON.parse(text) : null; } catch { readable = false; }
    if (response.ok) {
      if (!readable) throw problem('service');
      return data;
    }
    if (response.status < 400 || response.status >= 500) throw problem('service');
    const code = data && typeof data === 'object' ? String(data.code || data.error || '') : '';
    throw problem('refused', { status: response.status, code });
  }

  // Go where the server says, and only there. The query's own return address is never used.
  function go(url) {
    let target = null;
    try { target = new URL(String(url), window.location.origin); } catch { target = null; }
    if (!target || /^(javascript|data|vbscript|blob|file|about):$/i.test(target.protocol)) {
      throw problem('service');
    }
    window.location.assign(target.href);
    // A desktop app's own page may open elsewhere: do not spin for ever once it has been sent.
    setTimeout(() => {
      const spin = card.querySelector('[data-view="going"]:not([hidden]) .spin');
      if (!spin) return;
      resetSaved();
      spin.hidden = true;
      mood('idle');
      say(product ? T.returned(product) : T.in);
      $('going-text').textContent = T.close;
    }, 6000);
  }
  function follow(result) {
    if (!result || result.redirect !== true || typeof result.url !== 'string') return false;
    go(result.url);
    return true;
  }

  // The client's name, verified by the service against the signed query.
  async function verifiedName() {
    if (!clientId) throw problem('refused');
    const client = await call('/api/auth/oauth2/public-client-prelogin', {
      client_id: clientId, oauth_query: oauthQuery,
    });
    if (!client || typeof client !== 'object') throw problem('service');
    const name = typeof client.client_name === 'string' ? client.client_name.trim() : '';
    return name || clientId;
  }
  // After a refusal: is the request itself still good? A stale or changed one ends here.
  async function requestEnded() {
    if (!hasRequest) return false;
    try { await verifiedName(); return false; } catch (error) { return error.kind === 'refused'; }
  }

  // ---- One action at a time; waits; busy buttons -------------------------------------
  async function act(button, label, run) {
    if (acting) return;
    acting = true;
    const controls = [...card.querySelectorAll('button,input')];
    for (const control of controls) { control.disabled = true; control.setAttribute('data-acting', ''); }
    const text = button.querySelector('[data-label]') || button;
    const kept = [...text.childNodes];
    const spin = document.createElement('span');
    spin.className = 'spin';
    spin.setAttribute('aria-hidden', 'true');
    text.replaceChildren(label);
    button.dataset.busy = '';
    button.prepend(spin);
    try {
      await run();
    } finally {
      spin.remove();
      delete button.dataset.busy;
      text.replaceChildren(...kept);
      for (const control of controls) {
        control.removeAttribute('data-acting');
        control.disabled = control.hasAttribute('data-hold');
      }
      acting = false;
      if (document.activeElement === document.body && !button.disabled && button.offsetParent) {
        button.focus({ preventScroll: true });
      }
    }
  }
  const holds = new Map();
  function hold(key, seconds, controls, paint, done) {
    release(key);
    const until = Date.now() + seconds * 1000;
    for (const control of controls) { control.disabled = true; control.setAttribute('data-hold', ''); }
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      if (left > 0) return paint(left);
      release(key);
    };
    holds.set(key, { timer: setInterval(tick, 250), controls, done });
    tick();
  }
  function release(key) {
    const held = holds.get(key);
    if (!held) return;
    clearInterval(held.timer);
    holds.delete(key);
    for (const control of held.controls) {
      control.removeAttribute('data-hold');
      control.disabled = control.hasAttribute('data-acting');
    }
    if (held.done) held.done();
  }
  // A 429: say so, show the wait, and keep the buttons still until it is over.
  function rateLimited(seconds, waitId, controls) {
    const wait = $(waitId);
    mood('fail');
    say(T.rate, 'oops');
    wait.hidden = false;
    hold(waitId, seconds, controls, (left) => { wait.textContent = T.tryIn(left); }, () => { wait.hidden = true; });
  }
  function trouble(error, waitId, controls) {
    if (error.kind === 'rate') return rateLimited(error.wait, waitId, controls);
    mood('fail');
    say(error.kind === 'network' ? T.offline : T.broken, 'oops');
  }

  // ---- Shared ends ---------------------------------------------------------------------
  function stop(lead, name, line, note) {
    title(lead, name);
    mood('fail');
    say(line, 'oops');
    $('stop-text').textContent = note;
    show('stop', $('title'));
  }
  function ended() { stop(T.expiredTitle, '', T.expired, T.expiredNote); }
  function retry(error, again) {
    const button = $('retry');
    show('retry');
    button.onclick = () => { release('retry-wait'); again(); };
    trouble(error, 'retry-wait', [button]);
  }
  function going(lead) {
    resetSaved();
    if (lead) title(lead, '');
    $('going-text').textContent = product ? T.back(product) : T.backPlain;
    card.querySelector('[data-view="going"] .spin').hidden = false;
    show('going', $('title'));
  }

  // ====================================================================================
  // Sign in
  // ====================================================================================
  const webauthn = window.isSecureContext && typeof window.PublicKeyCredential === 'function' &&
    !!navigator.credentials && typeof navigator.credentials.get === 'function' &&
    typeof navigator.credentials.create === 'function';
  let whatsappOn = false;
  let googleOn = false;
  let signedIn = false;
  let proof = null;

  const bytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const text64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const listed = list => (Array.isArray(list) ? list : []).map(entry => ({ ...entry, id: bytes(entry.id) }));
  function requestOptions(json) {
    if (typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function') {
      try { return PublicKeyCredential.parseRequestOptionsFromJSON(json); } catch { /* by hand */ }
    }
    return { ...json, challenge: bytes(json.challenge), allowCredentials: listed(json.allowCredentials) };
  }
  function creationOptions(json) {
    if (typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function') {
      try { return PublicKeyCredential.parseCreationOptionsFromJSON(json); } catch { /* by hand */ }
    }
    return {
      ...json, challenge: bytes(json.challenge), user: { ...json.user, id: bytes(json.user.id) },
      excludeCredentials: listed(json.excludeCredentials),
    };
  }
  // WebAuthn JSON: the browser's own toJSON where it has one, the same shape by hand otherwise.
  function credentialJSON(credential) {
    if (typeof credential.toJSON === 'function') return credential.toJSON();
    const from = credential.response;
    const response = { clientDataJSON: text64(from.clientDataJSON) };
    if (from.attestationObject) {
      response.attestationObject = text64(from.attestationObject);
      if (typeof from.getTransports === 'function') response.transports = from.getTransports();
    } else {
      response.authenticatorData = text64(from.authenticatorData);
      response.signature = text64(from.signature);
      if (from.userHandle) response.userHandle = text64(from.userHandle);
    }
    return {
      id: credential.id, rawId: text64(credential.rawId), type: credential.type, response,
      clientExtensionResults: typeof credential.getClientExtensionResults === 'function' ?
        credential.getClientExtensionResults() : {},
      ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
    };
  }

  const savedNotes = saved => ({
    synced: {
      going: t('Synced to your other devices. Add a backup any time in your account:'),
      done: t('Your password manager keeps this passkey and syncs it to your other devices. A backup somewhere else keeps you in if you ever lose access to it.'),
    },
    device: {
      going: t('Saved on this device only. Add a backup soon in your account:'),
      done: t('This passkey is saved on this device only. If the device is lost or reset, you can’t sign in. Add a backup now, while you’re here.'),
    },
    unknown: {
      going: t('Add a backup passkey any time in your account:'),
      done: t('Your browser or password manager keeps this passkey. Add a backup so losing one device never locks you out.'),
    },
  })[saved];

  function savedLocation(credential) {
    try {
      const data = credential.response.getAuthenticatorData();
      if (Object.prototype.toString.call(data) === '[object ArrayBuffer]' && data.byteLength >= 37) {
        return new Uint8Array(data)[32] & 0x10 ? 'synced' : 'device';
      }
    } catch { /* Browsers can omit or refuse authenticator data. */ }
    return 'unknown';
  }

  function resetSaved() {
    if (page !== 'sign-in') return;
    for (const id of ['going-note', 'saved-chip', 'saved-progress', 'saved-mini', 'backup-link']) $(id).hidden = true;
    $('account-address').textContent = '';
    $('done-note').textContent = T.close;
  }

  function savedGoing(saved) {
    $('going-note').textContent = savedNotes(saved).going;
    $('account-address').textContent = window.location.host + '/account';
    $('going-note').hidden = $('saved-chip').hidden = false;
    const bar = $('saved-progress');
    void bar.offsetWidth;
    bar.hidden = false;
  }

  function savedDone(saved) {
    const mini = $('saved-mini');
    const [star, empty] = mini.querySelectorAll('.key-mark');
    star.style.setProperty('--x', '9%');
    star.style.setProperty('--y', '36px');
    empty.style.setProperty('--x', '28%');
    empty.style.setProperty('--y', '28px');
    $('done-note').textContent = savedNotes(saved).done;
    mini.hidden = $('backup-link').hidden = false;
  }

  // Signed in. The service may already have resumed the request; otherwise ask it to.
  async function entered(result, created, omitted, saved) {
    signedIn = true;
    // Some answers name nobody, only an address: the page keeps the language it has.
    if (result?.user && 'locale' in result.user) speak(result.user);
    // A ticket is spent once it has made an account, and kept for nothing else.
    ticket = '';
    if (!hasRequest) return done(created, saved);
    mood('jump');
    say(created ? T.saved : T.in);
    going(t('You’re signed in'));
    if (saved) {
      savedGoing(saved);
      await new Promise(resolve => setTimeout(resolve, 4000));
      $('saved-progress').hidden = true;
    }
    try {
      if (follow(result)) return;
      const next = await call('/api/auth/oauth2/continue', mustCreate && omitted ?
        { oauth_query: oauthQuery, created: true } : { oauth_query: oauthQuery, selected: true });
      if (!follow(next)) throw problem('service');
    } catch (error) {
      if (error.kind === 'refused') return ended();
      session();
      trouble(error, 'session-wait', [$('continue'), $('switch')]);
    }
  }
  function done(created, saved) {
    resetSaved();
    title(t('You’re signed in'), '');
    mood('jump');
    say(created ? T.saved : T.in);
    if (returnTo) {
      $('going-text').textContent = T.toDevice;
      show('going', $('title'));
      return go(returnTo);
    }
    if (toAccount && !created) return go('/account');
    if (saved) savedDone(saved);
    show('done', $('title'));
  }

  function help(open) {
    const steps = $('stuck-steps');
    steps.hidden = !open;
    $('stuck-toggle').setAttribute('aria-expanded', String(open));
  }

  function invitationHelp(error) {
    if (error.code === 'INVITATION_USED' && !$('stuck-toggle').closest('[data-view]').hidden) help(true);
  }

  function passkeys(line, tone) {
    help(false);
    title(mustCreate ? t('Create your account for') : t('Sign in to'), product || 'Automagik');
    const use = $('use-passkey');
    const create = $('create-passkey');
    if (mustCreate && create.classList.contains('secondary')) {
      // Asked to create: the same two choices, the new account first.
      create.classList.replace('secondary', 'primary');
      use.classList.replace('primary', 'secondary');
      create.querySelector('.aside').hidden = true;
      use.querySelector('[data-label]').textContent = t('I have a passkey');
      create.prepend(use.querySelector('svg'));
      use.before(create);
    }
    // Connecting a device needs a passkey: WhatsApp is not offered for it.
    $('whatsapp-offer').hidden = !whatsappOn || !!returnTo;
    who('genie');
    say(line || googleFailure() || (returnTo ? T.devicePasskey : T.passkey), tone);
    show('passkey');
  }
  function passkeyTrouble(error, creating, recovering = false) {
    const controls = recovering ? [$('recover-passkey')] : [$('use-passkey'), $('create-passkey'), $('use-whatsapp')];
    if (error.kind) return trouble(error, recovering ? 'recovery-wait' : 'passkey-wait', controls);
    const name = error && error.name;
    if (name === 'NotAllowedError' || name === 'AbortError') {
      if (!recovering) help(true);
      mood('hmm');
      return say(T.cancelled);
    }
    mood('fail');
    if (creating && name === 'InvalidStateError') return say(T.already, 'oops');
    if (name === 'NotSupportedError' || name === 'SecurityError' || name === 'ConstraintError') {
      return say(T.cannot, 'oops');
    }
    say(creating ? T.failedSave : T.failedUse, 'oops');
  }
  // The service's refusal of an invitation, in the page's words; '' for any other refusal.
  function invitation(code) {
    if (code === 'INVITATION_REQUIRED') return T.invite;
    if (code === 'INVITATION_USED') return T.inviteUsed;
    return code === 'INVITATION_INVALID' ? T.inviteBad : '';
  }
  async function refused(error, creating) {
    if (error.kind !== 'refused') return passkeyTrouble(error, creating);
    if (invitation(error.code)) {
      invitationHelp(error);
      mood('fail');
      return say(invitation(error.code), 'oops');
    }
    if (await requestEnded()) return ended();
    mood('fail');
    say(creating ? T.failedSave : T.failedUse, 'oops');
  }
  function usePasskey() {
    return act($('use-passkey'), T.waiting, async () => {
      mood('wait');
      say(T.prompt);
      try {
        // A recovery link can be opened in a browser signed in to a different account.
        if (recoveryLink) await call('/api/auth/sign-out', {});
        const options = await call('/api/auth/passkey/generate-authenticate-options');
        const credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
        mood('work');
        say(T.checking);
        const result = await call('/api/auth/passkey/verify-authentication', {
          response: credentialJSON(credential), ...(hasRequest ? { oauth_query: oauthQuery } : {}),
        });
        await entered(result, false, false);
      } catch (error) {
        await refused(error, false);
      }
    });
  }
  function createPasskey() {
    return act($('create-passkey'), T.waiting, async () => {
      mood('wait');
      say(T.promptSave);
      // Asked to create: the new account's sign-in is reported with `created`, not the query.
      const omitted = mustCreate;
      // No invitation, no new account: say so before anything is asked of the device.
      if (!ticket) { mood('hmm'); return say(T.invite); }
      try {
        if (signedIn) { await call('/api/auth/sign-out', {}); signedIn = false; }
        const options = await call('/api/auth/passkey/generate-register-options', undefined, { [TICKET_HEADER]: ticket });
        const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
        mood('work');
        say(T.checking);
        const result = await call('/api/auth/passkey/verify-registration', {
          response: credentialJSON(credential), createSession: true,
          ...(hasRequest && !omitted ? { oauth_query: oauthQuery } : {}),
        });
        await entered(result, true, omitted, savedLocation(credential));
      } catch (error) {
        await refused(error, true);
      }
    });
  }

  function recoveryRefused(line) {
    recoveryTicket = '';
    stop(t('Recover your account'), '', line, T.recoverNote);
  }
  function recoverPasskey() {
    return act($('recover-passkey'), T.waiting, async () => {
      mood('wait');
      say(T.promptSave);
      try {
        const headers = { [TICKET_HEADER]: recoveryTicket };
        const options = await call('/api/auth/passkey/recover/generate-register-options', undefined, headers);
        const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
        mood('work');
        say(T.checking);
        const result = await call('/api/auth/passkey/recover/verify-registration', {
          response: credentialJSON(credential),
        }, headers);
        if (result?.status !== true) throw problem('service');
        recoveryTicket = '';
        $('create-passkey').hidden = true;
        mood('jump');
        passkeys(T.recovered);
        $('title').focus({ preventScroll: true });
      } catch (error) {
        if (error.code === 'RECOVERY_USED') return recoveryRefused(T.recoverUsed);
        if (error.code === 'RECOVERY_INVALID' || error.code === 'RECOVERY_REQUIRED') return recoveryRefused(T.recoverBad);
        if (error.kind === 'refused') { mood('fail'); return say(T.failedSave, 'oops'); }
        passkeyTrouble(error, true, true);
      }
    });
  }

  // Already signed in here: carry on, or pick another account.
  function session() {
    title(t('Continue to'), product);
    mood('wave');
    say(T.here);
    show('session');
  }
  function carryOn() {
    return act($('continue'), T.backPlain, async () => {
      try {
        const next = await call('/api/auth/oauth2/continue', { oauth_query: oauthQuery, selected: true });
        if (!follow(next)) throw problem('service');
        going();
      } catch (error) {
        if (error.kind !== 'refused') return trouble(error, 'session-wait', [$('continue'), $('switch')]);
        if (await requestEnded()) return ended();
        signedIn = false;
        mood('idle');
        passkeys(T.again);
      }
    });
  }
  function signOut(button) {
    return act(button, t('Signing out…'), async () => {
      try {
        await call('/api/auth/sign-out', {});
        signedIn = false;
        speak();
        mood('idle');
        passkeys(button.id === 'sign-out' ? T.signedOut : undefined);
      } catch (error) {
        trouble(error, 'session-wait', [$('continue'), $('switch')]);
      }
    });
  }

  // ---- WhatsApp: only when the service has it on ---------------------------------------
  // The person sends one message from their own WhatsApp; nothing is sent to them and no
  // number or code is typed here. The page shows the message, waits and asks the service.
  function stopWhatsApp() {
    if (!proof) return;
    proof.stopped = true;
    clearTimeout(proof.timer);
    clearInterval(proof.clock);
    proof = null;
  }
  // WhatsApp is the way in on offer: the only one on this browser, or after a code ran out.
  function offer(line, tone, again) {
    stopWhatsApp();
    title(mustCreate ? t('Create your account for') : t('Sign in to'), product || 'Automagik');
    $('start-whatsapp').querySelector('[data-label]').textContent = again ? T.startAgain : T.useWhatsApp;
    $('offer-passkey').hidden = !webauthn;
    who('omni');
    mood(again ? 'hmm' : 'idle');
    say(line, tone);
    show('offer', again ? $('start-whatsapp') : undefined);
  }
  function startWhatsApp(button) {
    const first = button.id === 'use-whatsapp';
    return act(button, T.waStart, async () => {
      mood('work');
      say(T.waStarting);
      // Asked to create: the new account's sign-in is reported with `created`, not the query.
      const omitted = mustCreate;
      let started;
      try {
        if (omitted && signedIn) { await call('/api/auth/sign-out', {}); signedIn = false; }
        // A ticket is needed only if the number has no account yet; send it when there is one.
        started = await call('/api/auth/whatsapp/start', hasRequest && !omitted ? { oauth_query: oauthQuery } : {},
          ticket ? { [TICKET_HEADER]: ticket } : undefined);
      } catch (error) {
        if (error.kind !== 'refused') {
          return trouble(error, first ? 'passkey-wait' : 'offer-wait',
            first ? [$('use-passkey'), $('create-passkey'), button] : [button]);
        }
        if (invitation(error.code)) {
          invitationHelp(error);
          mood('fail');
          return say(invitation(error.code), 'oops');
        }
        if (error.status === 403 || await requestEnded()) return ended();
        mood('fail');
        return say(T.broken, 'oops');
      }
      let link = null;
      try { link = new URL(String(started && started.url)); } catch { link = null; }
      const code = started && typeof started.code === 'string' ? started.code : '';
      if (!link || link.protocol !== 'https:' || !/^[A-Za-z0-9]{4,12}$/.test(code)) {
        mood('fail');
        return say(T.broken, 'oops');
      }
      waiting(link, code, Number(started.expiresAt), omitted);
    });
  }
  function waiting(link, code, expiresAt, omitted) {
    stopWhatsApp();
    const run = { stopped: false, asking: false, held: false, timer: 0, clock: 0 };
    proof = run;
    // On a phone the button opens WhatsApp; on a desk the phone scans the same link.
    const onPhone = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    const words = link.searchParams.get('text') || '';
    $('wa-words').textContent = words.endsWith(code) ? words.slice(0, -code.length).trim() : '';
    $('wa-code').textContent = code;
    const drawn = !onPhone && drawCode($('qr-code'), link.href);
    $('qr').hidden = !drawn;
    $('proof').classList.toggle('with-qr', drawn);
    $('wa-step-open').textContent = drawn ? T.waStepScan : T.waStepOpen;
    const open = $('open-whatsapp');
    open.href = link.href;
    open.className = drawn ? 'button secondary' : 'button primary';
    open.querySelector('[data-label]').textContent = drawn ? T.waOpenHere : t('Open WhatsApp');
    $('leave-whatsapp').hidden = !webauthn;
    const line = drawn ? T.waScan : T.waOpen;
    title(mustCreate ? t('Create your account for') : t('Sign in to'), product || 'Automagik');
    who('omni');
    mood('wait');
    say(line);
    show('whatsapp', $('title'));

    const until = Math.min(Number.isFinite(expiresAt) ? expiresAt : Infinity, Date.now() + 300000);
    const paint = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      $('wa-left').textContent = left ? T.waLeft(`${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`) : T.waStill;
    };
    paint();
    run.clock = setInterval(paint, 1000);
    let steady = true;
    const next = (wait) => { run.asking = false; if (!run.stopped) run.timer = setTimeout(ask, wait); };
    async function ask() {
      if (run.stopped || run.asking) return;
      run.asking = true;
      run.held = false;
      let result;
      try {
        result = await call('/api/auth/whatsapp/status');
      } catch (error) {
        if (run.stopped) return;
        steady = false;
        if (error.kind === 'rate') { mood('hmm'); say(T.waSlow); run.held = true; return next(error.wait * 1000); }
        if (error.kind === 'refused') {
          stopWhatsApp();
          if (invitation(error.code)) return offer(invitation(error.code), 'oops', true);
          return error.status === 403 || await requestEnded() ? ended() : offer(T.waExpired, '', true);
        }
        mood('fail');
        say(error.kind === 'network' ? T.offline : T.broken, 'oops');
        return next(2000);
      }
      if (run.stopped) return;
      const status = result && typeof result === 'object' ? result.status : '';
      if (status === 'verified' || (result && result.redirect === true)) {
        stopWhatsApp();
        return entered(result, false, omitted);
      }
      if (status === 'invitation_required' || status === 'invitation_used') {
        stopWhatsApp();
        return offer(status === 'invitation_used' ? T.inviteUsed : T.waInvite, 'oops', true);
      }
      if (status !== 'pending') return offer(T.waExpired, '', true);
      if (!steady) { steady = true; mood('wait'); say(line); }
      next(2000);
    }
    // Back from WhatsApp: ask at once instead of waiting for the next turn.
    run.now = () => { if (!run.held) { clearTimeout(run.timer); ask(); } };
    next(2000);
  }
  function leaveWhatsApp() {
    stopWhatsApp();
    mood('idle');
    passkeys();
  }

  // A QR code for the WhatsApp link, drawn here so nothing leaves this origin. Byte mode,
  // error correction M, versions 1 to 10 (up to 213 bytes): [codewords, check words per block,
  // blocks] and the centres of the alignment marks.
  const QR = [null, [26, 10, 1, []], [44, 16, 1, [6, 18]], [70, 26, 1, [6, 22]], [100, 18, 2, [6, 26]],
    [134, 24, 2, [6, 30]], [172, 16, 4, [6, 34]], [196, 18, 4, [6, 22, 38]], [242, 22, 4, [6, 24, 42]],
    [292, 22, 5, [6, 26, 46]], [346, 26, 5, [6, 28, 50]]];
  function codeMatrix(text) {
    const data = [...new TextEncoder().encode(text)];
    let version = 1;
    const room = v => QR[v][0] - QR[v][1] * QR[v][2];
    while (version <= 10 && 4 + (version < 10 ? 8 : 16) + data.length * 8 > room(version) * 8) version++;
    if (version > 10) return null;
    const [total, checks, count, marks] = QR[version];
    // The message: mode, length, bytes, an end mark, then padding to the version's room.
    const bits = [];
    const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    put(4, 4);
    put(data.length, version < 10 ? 8 : 16);
    for (const byte of data) put(byte, 8);
    put(0, Math.min(4, room(version) * 8 - bits.length));
    put(0, (8 - bits.length % 8) % 8);
    for (let pad = 0xec; bits.length < room(version) * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
    const words = [];
    for (let i = 0; i < bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((byte, bit) => byte << 1 | bit, 0));
    // Check words (Reed-Solomon over GF(256)), block by block, then interleaved.
    const times = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
    const divisor = new Array(checks).fill(0);
    divisor[checks - 1] = 1;
    for (let i = 0, root = 1; i < checks; i++, root = times(root, 2)) {
      for (let j = 0; j < checks; j++) { divisor[j] = times(divisor[j], root); if (j + 1 < checks) divisor[j] ^= divisor[j + 1]; }
    }
    const short = count - total % count;
    const length = Math.floor(total / count);
    const blocks = [];
    for (let i = 0, at = 0; i < count; i++) {
      const part = words.slice(at, at + length - checks + (i < short ? 0 : 1));
      at += part.length;
      const rest = new Array(checks).fill(0);
      for (const byte of part) {
        const factor = byte ^ rest.shift();
        rest.push(0);
        divisor.forEach((value, j) => { rest[j] ^= times(value, factor); });
      }
      if (i < short) part.push(0);
      blocks.push(part.concat(rest));
    }
    const stream = [];
    for (let i = 0; i < blocks[0].length; i++) {
      blocks.forEach((block, j) => { if (i !== length - checks || j >= short) stream.push(block[i]); });
    }
    // The grid: the fixed marks first, then the message in its zigzag.
    const size = version * 4 + 17;
    const grid = Array.from({ length: size }, () => new Array(size).fill(false));
    const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
    const mark = (x, y, dark) => { if (x >= 0 && x < size && y >= 0 && y < size) { grid[y][x] = dark; fixed[y][x] = true; } };
    for (let i = 0; i < size; i++) { mark(6, i, i % 2 === 0); mark(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        mark(cx + dx, cy + dy, ring !== 2 && ring !== 4);
      }
    }
    const last = marks.length - 1;
    marks.forEach((cx, i) => marks.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
    const format = (mask) => {
      let rest = mask;
      for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
      const value = (mask << 10 | rest) ^ 0x5412;
      const bit = i => ((value >>> i) & 1) !== 0;
      for (let i = 0; i <= 5; i++) mark(8, i, bit(i));
      mark(8, 7, bit(6)); mark(8, 8, bit(7)); mark(7, 8, bit(8));
      for (let i = 9; i < 15; i++) mark(14 - i, 8, bit(i));
      for (let i = 0; i < 8; i++) mark(size - 1 - i, 8, bit(i));
      for (let i = 8; i < 15; i++) mark(8, size - 15 + i, bit(i));
      mark(8, size - 8, true);
    };
    format(0);
    if (version >= 7) {
      let rest = version;
      for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
      const value = version << 12 | rest;
      for (let i = 0; i < 18; i++) {
        const dark = ((value >>> i) & 1) !== 0;
        mark(size - 11 + i % 3, Math.floor(i / 3), dark);
        mark(Math.floor(i / 3), size - 11 + i % 3, dark);
      }
    }
    let placed = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step++) for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (fixed[y][x] || placed >= stream.length * 8) continue;
        grid[y][x] = ((stream[placed >>> 3] >>> (7 - (placed & 7))) & 1) !== 0;
        placed++;
      }
    }
    // The mask that leaves the calmest pattern, by the standard's four penalties.
    const MASKS = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, x => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
      (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0,
      (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0];
    const flip = (mask) => {
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[mask](x, y)) grid[y][x] = !grid[y][x];
    };
    const penalty = () => {
      let score = 0;
      let dark = 0;
      const lines = [];
      for (let i = 0; i < size; i++) {
        lines.push(grid[i].map(cell => (cell ? '1' : '0')).join(''));
        lines.push(grid.map(row => (row[i] ? '1' : '0')).join(''));
      }
      for (const line of lines) {
        for (const run of line.match(/0{5,}|1{5,}/g) || []) score += run.length - 2;
        for (const pattern of ['10111010000', '00001011101']) {
          for (let at = line.indexOf(pattern); at >= 0; at = line.indexOf(pattern, at + 1)) score += 40;
        }
      }
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        if (grid[y][x]) dark++;
        if (x + 1 < size && y + 1 < size && grid[y][x] === grid[y][x + 1] &&
            grid[y][x] === grid[y + 1][x] && grid[y][x] === grid[y + 1][x + 1]) score += 3;
      }
      return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
    };
    let best = 0;
    let least = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      flip(mask);
      format(mask);
      const score = penalty();
      if (score < least) { least = score; best = mask; }
      flip(mask);
    }
    flip(best);
    format(best);
    return grid;
  }
  function drawCode(svg, text) {
    const grid = codeMatrix(text);
    if (!grid) return false;
    const quiet = 2;
    let path = '';
    grid.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x + quiet} ${y + quiet}h1v1h-1z`; }));
    const shape = document.createElementNS(svg.namespaceURI, 'path');
    shape.setAttribute('class', 'qr-dark');
    shape.setAttribute('d', path);
    svg.setAttribute('viewBox', `0 0 ${grid.length + quiet * 2} ${grid.length + quiet * 2}`);
    svg.replaceChildren(shape);
    return true;
  }

  function googleFailure() {
    if (googleError === 'invitation') return T.invite;
    if (googleError === 'create') return t('Choose a Google account that is new to Automagik ID.');
    if (googleError === 'failed') return t('Could not sign in with Google. Try again.');
    return '';
  }

  async function startGoogle() {
    const button = $('use-google');
    await act(button, t('Opening Google…'), async () => {
      try {
        const body = hasRequest ? { oauth_query: oauthQuery } : {};
        const result = await call('/api/auth/sign-in/social', body,
          ticket ? { [TICKET_HEADER]: ticket } : undefined);
        const url = new URL(result.url);
        if (url.protocol !== 'https:' || url.host !== 'accounts.google.com' || url.username ||
            url.password || url.pathname !== '/o/oauth2/v2/auth') throw problem('service');
        window.location.assign(url.href);
      } catch (error) {
        invitationHelp(error);
        say(invitation(error.code) || t('Could not sign in with Google. Try again.'), 'oops');
      }
    });
  }

  async function signIn() {
    if (recoveryLink) {
      if (!recoveryTicket || hasRequest) return recoveryRefused(T.recoverBad);
      if (!webauthn) return stop(t('Recover your account'), '', T.unsupported, T.unsupportedNote);
      title(t('Recover your account'), '');
      mood('wave');
      say(T.recover);
      return show('recovery');
    }
    title(t('Sign in'), '');
    mood('work');
    say(T.moment);
    show('loading');
    const [config, current, name] = await Promise.allSettled([
      call('/api/id/config'), call('/api/auth/get-session'), hasRequest ? verifiedName() : Promise.resolve(''),
    ]);
    if (name.status === 'rejected') {
      return name.reason.kind === 'refused' ? ended() : retry(name.reason, signIn);
    }
    product = name.value;
    // A config failure leaves passkeys usable and the WhatsApp option hidden.
    whatsappOn = config.status === 'fulfilled' && !!config.value && config.value.whatsappEnabled === true;
    googleOn = config.status === 'fulfilled' && config.value?.googleEnabled === true;
    signedIn = current.status === 'fulfilled' && !!current.value && !!current.value.session;
    if (current.status === 'fulfilled') speak(current.value?.user);
    if (returnTo) {
      // Only a passkey session can connect a device; any other sign-in uses a passkey first.
      if (signedIn && current.value.session.signInMethod === 'passkey') return done(false);
      if (!webauthn) return stop(t('Sign in to'), 'Automagik', T.unsupported, T.unsupportedNote);
      mood('wave');
      return passkeys();
    }
    if (signedIn && !mustCreate && !hasRequest) return done(false);
    if (signedIn && !mustCreate && !mustBeFresh) return session();
    if (!webauthn) {
      if (whatsappOn) return offer(googleFailure() || T.unsupportedWhatsApp);
      if (googleOn) {
        title(t('Sign in to'), product || 'Automagik');
        say(googleFailure() || t('Continue with your Google account.'));
        return show('google');
      }
      return stop(t('Sign in to'), product || 'Automagik', T.unsupported, T.unsupportedNote);
    }
    mood('wave');
    passkeys();
  }

  // ====================================================================================
  // Allow access
  // ====================================================================================
  function askRow(list, strong, detail) {
    const item = document.createElement('li');
    const tick = document.createElement('span');
    tick.className = 'tick';
    tick.setAttribute('aria-hidden', 'true');
    const ask = document.createElement('div');
    ask.className = 'ask';
    const head = document.createElement('strong');
    head.append(strong);
    const sub = document.createElement('span');
    sub.textContent = detail;
    ask.append(head, sub);
    item.append(tick, ask);
    list.append(item);
  }
  function scopeRows(list, scope) {
    const row = (strong, detail) => askRow(list, strong, detail);
    for (const each of new Set(String(scope || '').split(' ').filter(Boolean))) {
      const known = Object.hasOwn(T.scopes, each) ? T.scopes[each] : null;
      if (known) { row(known[0], known[1]); continue; }
      // A scope this page has no words for is shown as it is, never hidden.
      const raw = document.createElement('code');
      raw.textContent = each;
      row(raw, T.otherScope);
    }
  }
  function asks() {
    const list = $('asks');
    const row = (strong, detail) => askRow(list, strong, detail);
    list.replaceChildren();
    scopeRows(list, asked.get('scope'));
    let claims = null;
    try { claims = JSON.parse(asked.get('claims') || 'null'); } catch { claims = null; }
    const names = new Set();
    for (const part of ['userinfo', 'id_token']) {
      if (claims && claims[part] && typeof claims[part] === 'object') {
        for (const key of Object.keys(claims[part])) names.add(key);
      }
    }
    if (names.size) row(T.claims, [...names].join(', '));
    $('asks-label').hidden = !list.children.length;
  }
  function decide(accept) {
    const buttons = [$('allow'), $('deny')];
    return act(accept ? $('allow') : $('deny'), accept ? T.allowing : T.cancelling, async () => {
      try {
        const result = await call('/api/auth/oauth2/consent', { accept, oauth_query: oauthQuery });
        if (!follow(result)) throw problem('service');
        const [lead, line] = accept ? T.allowed : T.refused;
        mood(accept ? 'jump' : 'idle');
        say(line);
        going(lead);
      } catch (error) {
        if (error.kind !== 'refused') return trouble(error, 'ask-wait', buttons);
        if (error.status === 401) return timedOut();
        if (error.status === 403) return stop(t('Not allowed'), '', T.notAllowed, T.notAllowedNote(product));
        ended();
      }
    });
  }
  function timedOut() {
    title(t('Sign in again'), '');
    mood('idle');
    say(T.timedOut);
    show('expired', $('title'));
  }
  async function consent() {
    title(t('Allow access'), '');
    mood('work');
    say(T.moment);
    show('loading');
    if (!hasRequest) return ended();
    const [current, name] = await Promise.allSettled([call('/api/auth/get-session'), verifiedName()]);
    if (name.status === 'rejected') {
      return name.reason.kind === 'refused' ? ended() : retry(name.reason, consent);
    }
    if (current.status === 'rejected') {
      return current.reason.kind === 'refused' ? timedOut() : retry(current.reason, consent);
    }
    product = name.value;
    speak(current.value?.user);
    if (!current.value || !current.value.session) return timedOut();
    asks();
    title(t('Allow##ask'), `${product}?`);
    mood('idle');
    say(T.trust(product));
    show('ask');
  }

  // ====================================================================================
  // Connect a device (RFC 8628): a terminal shows a code, the person allows it here
  // ====================================================================================
  // Codes are letters and digits; the page shows them as the terminal does, in two halves.
  const plainCode = text => String(text || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 32);
  const shownCode = text => {
    const code = plainCode(text);
    return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
  };
  let deviceCode = '';
  // The account's own name, never the placeholder a new account starts with.
  function personName(user) {
    const name = user && typeof user.name === 'string' ? user.name.trim() : '';
    return name && name !== 'Automagik user' ? name : '';
  }
  function badge(user) {
    const name = personName(user);
    $('who').textContent = name ? T.signedInAs(name) : T.signedInId;
  }
  // Only a passkey sign-in connects a device: sign in, then come back to this code.
  function toSignIn(code) {
    const here = code ? `/device?user_code=${encodeURIComponent(code)}` : '/device';
    title(t('Connect a device'), '');
    mood('wave');
    say(T.deviceSignIn);
    show('going', $('title'));
    window.location.assign(`/sign-in?return_to=${encodeURIComponent(here)}`);
  }
  function enterCode(line, tone) {
    title(t('Connect a device'), '');
    mood(tone ? 'fail' : 'wave');
    say(line || T.deviceEnter, tone);
    show('code', $('user-code'));
  }
  function deviceEnded(lead, line, note) {
    deviceCode = '';
    stop(lead, '', line, note);
  }
  // The request behind a code the person just claimed, as the service names it: its reviewed
  // client and resources. Only the account that claimed it is told who asks, and the page names
  // that account, which another tab may have changed since this page loaded.
  function reviewDevice(code, found) {
    if (!found || typeof found !== 'object' || typeof found.client_id !== 'string' || !found.client_id ||
        !found.account || typeof found.account !== 'object') {
      throw problem('service');
    }
    badge(found.account);
    deviceCode = code;
    const name = typeof found.client_name === 'string' ? found.client_name.trim() : '';
    product = name || found.client_id;
    const list = $('asks');
    list.replaceChildren();
    scopeRows(list, found.scope);
    const resources = Array.isArray(found.resource_names) ? found.resource_names : [];
    for (const resource of resources) if (typeof resource === 'string' && resource) askRow(list, T.resource(resource), T.resourceNote);
    $('asks-label').hidden = !list.children.length;
    $('ask-code').textContent = T.deviceCode(shownCode(code));
    title(t('Allow##ask'), `${product}?`);
    mood('idle');
    say(T.deviceTrust(product));
    show('ask');
  }
  function deviceRefused(error, code, waitId, controls) {
    if (error.kind !== 'refused') return trouble(error, waitId, controls);
    if (error.status === 401 || error.status === 403) return toSignIn(code);
    if (error.code === 'expired_token') return deviceEnded(T.deviceExpiredTitle, T.deviceExpired, T.deviceAgain);
    if (error.status === 409 && error.code === 'access_denied') return deviceEnded(t('Not allowed'), T.deviceOther, T.deviceOtherNote);
    if (error.status === 409 || deviceCode) return deviceEnded(T.deviceUsedTitle, T.deviceUsed, T.deviceAgain);
    $('user-code').setAttribute('aria-invalid', 'true');
    return enterCode(T.deviceWrong, 'oops');
  }
  function checkCode() {
    const field = $('user-code');
    const code = plainCode(field.value);
    field.value = shownCode(code);
    if (!/^[A-Z0-9]{4,32}$/.test(code)) {
      field.setAttribute('aria-invalid', 'true');
      mood('hmm');
      return say(T.deviceType);
    }
    field.removeAttribute('aria-invalid');
    return act($('check'), T.checking, async () => {
      mood('work');
      say(T.checking);
      try {
        // Continue claims the code for this account: a same-origin POST, never a page load.
        reviewDevice(code, await call('/api/id/device/claim', { user_code: code }));
      } catch (error) {
        deviceRefused(error, shownCode(code), 'code-wait', [$('check')]);
      }
    });
  }
  function answerDevice(accept) {
    const buttons = [$('approve'), $('refuse')];
    return act(accept ? $('approve') : $('refuse'), accept ? T.allowing : T.cancelling, async () => {
      try {
        const result = await call(accept ? '/api/id/device/approve' : '/api/id/device/deny', { user_code: deviceCode });
        if (!result || result.success !== true) throw problem('service');
        deviceCode = '';
        title(accept ? t('You’re signed in to') : t('Cancelled'), accept ? product : '');
        mood(accept ? 'jump' : 'idle');
        say(accept ? T.allSet : T.refused[1]);
        $('done-text').textContent = accept ? T.deviceDone(product) : T.deviceRefused;
        show('done', $('title'));
      } catch (error) {
        deviceRefused(error, shownCode(deviceCode), 'ask-wait', buttons);
      }
    });
  }
  async function device() {
    title(t('Connect a device'), '');
    mood('work');
    say(T.moment);
    show('loading');
    let current;
    try { current = await call('/api/auth/get-session'); } catch (error) { return retry(error, device); }
    speak(current?.user);
    const given = shownCode(asked.get('user_code'));
    if (!current || !current.session || current.session.signInMethod !== 'passkey') return toSignIn(given);
    badge(current.user);
    $('user-code').value = given;
    // Never allowed on load: the person checks the code and answers.
    enterCode();
  }

  // ====================================================================================
  // Signed in: the last page of a loopback sign-in, sent here by the app itself
  // ====================================================================================
  async function signedInPage() {
    title(t('You’re signed in'), '');
    mood('work');
    say(T.moment);
    show('loading');
    // The app is named only if the service knows it as a reviewed app; its text is never shown.
    const app = asked.get('app') || '';
    const [known, current] = await Promise.allSettled([
      /^[a-z0-9][a-z0-9-]{0,63}$/.test(app) ? call(`/api/id/app?client_id=${encodeURIComponent(app)}`) : Promise.resolve(null),
      call('/api/auth/get-session'),
    ]);
    const name = known.status === 'fulfilled' && known.value && typeof known.value.client_name === 'string' ?
      known.value.client_name.trim() : '';
    if (current.status === 'fulfilled') speak(current.value?.user);
    const person = current.status === 'fulfilled' && current.value ? personName(current.value.user) : '';
    title(name ? t('You’re signed in to') : t('You’re signed in'), name);
    $('who').textContent = person ? T.signedInAs(person) : '';
    $('who').hidden = !person;
    $('done-text').textContent = T.closeTab;
    mood('jump');
    say(T.allSet);
    show('done', $('title'));
  }

  // ---- Wiring --------------------------------------------------------------------------
  const on = (id, event, handler) => { const node = $(id); if (node) node.addEventListener(event, handler); };
  on('use-passkey', 'click', usePasskey);
  on('create-passkey', 'click', createPasskey);
  on('recover-passkey', 'click', recoverPasskey);
  on('stuck-toggle', 'click', () => help($('stuck-steps').hidden));
  on('use-google', 'click', startGoogle);
  on('use-whatsapp', 'click', () => startWhatsApp($('use-whatsapp')));
  on('start-whatsapp', 'click', () => startWhatsApp($('start-whatsapp')));
  on('offer-passkey', 'click', leaveWhatsApp);
  on('leave-whatsapp', 'click', leaveWhatsApp);
  on('continue', 'click', carryOn);
  on('switch', 'click', () => signOut($('switch')));
  on('sign-out', 'click', () => signOut($('sign-out')));
  on('allow', 'click', () => decide(true));
  on('deny', 'click', () => decide(false));
  on('sign-in-again', 'click', () => { window.location.assign(`/sign-in?${oauthQuery}`); });
  on('check', 'click', checkCode);
  on('user-code', 'keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); checkCode(); } });
  on('approve', 'click', () => answerDevice(true));
  on('refuse', 'click', () => answerDevice(false));
  on('another', 'click', () => { $('user-code').value = ''; $('user-code').removeAttribute('aria-invalid'); enterCode(); });
  // Leaving stops the asking; coming back from WhatsApp asks at once.
  window.addEventListener('pagehide', stopWhatsApp);
  document.addEventListener('visibilitychange', () => { if (proof && document.visibilityState === 'visible') proof.now(); });
  // Back from the product: start clean instead of showing a finished state.
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload(); });

  if (page === 'consent') consent();
  else if (page === 'device') device();
  else if (page === 'signed-in') signedInPage();
  else signIn();
})();

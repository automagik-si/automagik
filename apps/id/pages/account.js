'use strict';

(() => {
  const { t, speak, locale: pageLocale } = window.idWords;
  const byId = id => document.getElementById(id);
  const card = byId('card');
  const name = byId('account-name');
  const image = byId('avatar-image');
  const monogram = byId('avatar-monogram');
  const file = byId('avatar-file');
  const choose = byId('choose-photo');
  const remove = byId('remove-photo');
  const languages = byId('language');
  const choices = [...languages.querySelectorAll('[data-locale]')];
  const signOut = byId('account-sign-out');
  const status = byId('account-status');
  const scene = byId('scene');
  const ways = byId('ways-in');
  const keys = byId('keys');
  const keySky = byId('key-sky');
  const add = byId('add-key');
  const keyIcon = add.querySelector('.key-icon');
  const workspace = byId('workspace-link');
  const connect = byId('connect-google');
  const disconnect = byId('disconnect-google');
  const views = [...card.querySelectorAll('[data-view]')];
  const avatarPath = /^\/avatars\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const maxBytes = 256 * 1024;
  const maxInputBytes = 25 * 1024 * 1024;
  const invalidPhoto = () => t('Choose a valid PNG, JPEG or WebP image.');
  const largePhoto = () => t('Choose a photo no larger than 256 KiB.');
  const endedMessage = () => t('Your session ended. Sign in again.');
  const switchedMessage = () => t('That passkey is for another account. You’re signed in to it now.');
  const confirmSpeech = () => t('Quick check first: use a passkey you already have.');
  const googleOld = () => t('Sign in again before adding a passkey.');
  const phases = mode => ({
    confirming: [t('Waiting for your passkey…'), t('Follow the prompt on your device.')],
    creating: [t('Follow the prompt…'), t('Follow the prompt to save your new passkey.')],
    saving: [t('Saving…'), t('Checking…')],
  })[mode];
  const supported = window.isSecureContext && typeof window.PublicKeyCredential === 'function' &&
    typeof navigator.credentials?.get === 'function' && typeof navigator.credentials?.create === 'function';
  let generation = 0;
  let current = null;
  let photoTimer;
  let picture = null;
  let language = null;
  let person = '';
  let busy = false;
  let waiting = false;

  function personName(given) {
    person = given;
    const display = given || t('Automagik user');
    name.textContent = display;
    monogram.textContent = Array.from(display)[0].toLocaleUpperCase();
  }

  function safePath(value) {
    const origin = window.location.origin;
    if (typeof value !== 'string' || !value.startsWith(origin)) return null;
    const path = value.slice(origin.length);
    return avatarPath.test(path) ? path : null;
  }

  function announce(message, error = false) {
    status.toggleAttribute('data-error', error);
    status.textContent = message;
  }

  function show(view, focus = false) {
    for (const panel of views) panel.hidden = panel.dataset.view !== view;
    views.find(panel => panel.dataset.view === view).append(status);
    scene.closest('.column').dataset.screen = view === 'profile' ? 'ways' : 'signed-out';
    card.setAttribute('aria-busy', String(view === 'loading'));
    if (focus) byId('title').focus();
  }

  function controls() {
    choose.disabled = busy || waiting;
    remove.disabled = busy || waiting || !picture;
    for (const choice of choices) choice.disabled = busy;
    for (const button of [signOut, connect, disconnect, byId('not-now')]) button.disabled = busy;
    add.disabled = busy || !!current?.cooldown;
    const plus = byId('key-plus');
    if (plus) plus.disabled = add.disabled || current.mode === 'confirm';
  }

  function fallback() {
    image.hidden = true;
    image.removeAttribute('src');
    monogram.hidden = false;
  }

  function preview(path) {
    picture = path;
    if (picture) {
      image.src = picture;
      image.hidden = false;
      monogram.hidden = true;
    } else {
      fallback();
    }
    choose.textContent = picture ? t('Change photo') : t('Choose photo');
    remove.hidden = !picture;
    controls();
  }

  const languageName = locale => choices.find(choice => choice.dataset.locale === locale)?.textContent;

  // The person's own choice, or null for Automatic, which says the language it means when the
  // service has seen one: `detected` is what their browser asked for at the last sign-in.
  function showLanguage(locale, detected) {
    language = locale && languageName(locale) ? locale : null;
    for (const choice of choices) choice.setAttribute('aria-pressed', String(choice.dataset.locale === (language ?? '')));
    const meaning = detected && languageName(detected);
    byId('language-auto').textContent = meaning
      ? t('Automatic ({language})', { language: meaning }) : t('Automatic');
  }

  async function call(path, options) {
    try {
      return await fetch(path, {
        credentials: 'include', cache: 'no-store', redirect: 'manual', ...options,
        headers: { Accept: 'application/json', ...options?.headers },
      });
    } catch (error) {
      throw Object.assign(new Error('Network error', { cause: error }), { network: true });
    }
  }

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

  function post(path, body = {}) {
    return call(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  async function read(response) {
    if (response.ok) return response.json();
    const error = Object.assign(new Error('Request refused'), { status: response.status });
    if (error.status === 403) error.code = (await response.json().catch(() => null))?.code;
    if (error.status === 429) {
      const seconds = Number(response.headers.get('X-Retry-After') || response.headers.get('Retry-After'));
      error.wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.ceil(seconds), 3600) : 30;
    }
    throw error;
  }

  function freshSession(timestamp, margin, now = Date.now()) {
    if (typeof timestamp !== 'string' && typeof timestamp !== 'number') return null;
    const age = now - new Date(timestamp).getTime();
    return Number.isFinite(age) ? age >= 0 && age < 300000 - margin : null;
  }

  function passkeyDate(value, language = 'en') {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const date = new Date(value);
    if (!Number.isFinite(+date)) return '';
    const parts = new Intl.DateTimeFormat(language, {
      day: 'numeric', month: 'short', year: 'numeric',
    }).formatToParts(date);
    return ['day', 'month', 'year'].map(type => parts.find(part => part.type === type).value).join(' ');
  }

  // Stored with the passkey, so always in English; `passkeyLabel` shows it.
  function passkeyName(attachment, agent) {
    if (attachment === 'cross-platform') return 'Security key or phone';
    const browser = /Edg(?:A|iOS)?\//.test(agent) ? 'Edge'
      : /(?:Firefox|FxiOS)\//.test(agent) ? 'Firefox'
      : /(?:Chrome|CriOS)\//.test(agent) ? 'Chrome'
      : /Safari\//.test(agent) ? 'Safari' : '';
    const platform = /iPhone/.test(agent) ? 'iPhone'
      : /iPad/.test(agent) ? 'iPad'
      : /Android/.test(agent) ? 'Android'
      : /Macintosh/.test(agent) ? 'Mac'
      : /Windows/.test(agent) ? 'Windows'
      : /Linux/.test(agent) ? 'Linux' : '';
    return browser && platform ? `${browser} on ${platform}` : undefined;
  }

  // A name this page gave is shown in the page's language, anything else as it is.
  function passkeyLabel(name) {
    if (typeof name !== 'string' || !name) return t('Passkey');
    if (name === passkeyName('cross-platform')) return t('Security key or phone');
    const [, browser, platform] = /^(Edge|Firefox|Chrome|Safari) on (iPhone|iPad|Android|Mac|Windows|Linux)$/.exec(name) || [];
    return browser ? t('{browser} on {platform}', { browser, platform }) : name;
  }

  function say(text, mood, tone) {
    const bubble = byId('say');
    const pet = byId('pet');
    bubble.hidden = !text;
    if (tone) bubble.dataset.tone = tone;
    else delete bubble.dataset.tone;
    if (scene.dataset.mood !== mood) {
      scene.dataset.mood = mood;
      pet.classList.remove('start');
      void pet.offsetWidth;
      pet.classList.add('start');
    }
    if (bubble.textContent !== text) {
      bubble.textContent = text;
      bubble.classList.remove('pop');
      void bubble.offsetWidth;
      bubble.classList.add('pop');
    }
  }

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function art(tag, attributes) {
    const element = document.createElementNS(keyIcon.namespaceURI, tag);
    for (const [attribute, value] of Object.entries(attributes)) element.setAttribute(attribute, value);
    return element;
  }

  function chart(count, available, added) {
    const capacity = 6;
    const stars = Math.min(count, capacity);
    const target = count < 3;
    const overflow = count > capacity;
    const total = stars + Number(target || overflow);
    const y = [36, 28, 39, 25, 36, 26, 32];
    const step = total >= 6 ? 82 / (total - 1) : 19;
    const points = Array.from({ length: total }, (_, index) => [9 + index * step, y[index]]);
    const colors = ['cyan', 'lilac', 'pink'];
    const track = art('svg', { class: 'key-sky-art', viewBox: '0 0 100 64', preserveAspectRatio: 'none',
      'aria-hidden': 'true', focusable: 'false' });
    const marks = [];
    const position = (element, [x, y]) => {
      element.style.setProperty('--x', `${x}%`);
      element.style.setProperty('--y', `${y}px`);
    };
    for (let index = 1; index < total; index++) {
      const [px, py] = points[index - 1];
      const [x, y] = points[index];
      const dashed = (target || overflow) && index === total - 1;
      const newLine = added && index === stars - 1 && count <= capacity;
      track.append(art('path', { class: `sky-line${dashed ? ' open-line' : ''}${newLine ? ' key-line-new' : ''}`,
        d: `M${px} ${py} L${x} ${y}` }));
    }
    for (let index = 0; index < stars; index++) {
      const mark = art('svg', { class: added && index === count - 1 ? 'key-mark key-star-new' : 'key-mark',
        viewBox: '0 0 20 20', 'aria-hidden': 'true', focusable: 'false' });
      mark.append(art('circle', { class: `node node-${colors[index % 3]}`, cx: 10, cy: 10, r: index === 0 ? 8 : 7 }));
      position(mark, points[index]);
      marks.push(mark);
    }
    if (target || overflow) {
      let end;
      if (target && available) {
        end = node('button', 'key-plus');
        end.id = 'key-plus';
        end.type = 'button';
        end.setAttribute('aria-label', t('Add a passkey'));
        const plus = node('span', '', '+');
        plus.setAttribute('aria-hidden', 'true');
        end.append(plus);
        end.addEventListener('click', startAdd);
      } else {
        end = overflow ? node('span', 'key-overflow', `+${count - capacity}`) : node('span', 'key-empty key-mark');
        end.setAttribute('aria-hidden', 'true');
      }
      position(end, points.at(-1));
      marks.push(end);
    }
    keySky.replaceChildren(track, ...marks);
  }

  function keyRow(key, account, addedId) {
    const row = node('li', key.id === addedId ? 'key-row-new' : '');
    const tick = node('span', 'tick');
    tick.setAttribute('aria-hidden', 'true');
    tick.append(keyIcon.cloneNode(true));
    const detail = node('div', 'ask');
    const label = node('div', 'key-name');
    label.append(node('strong', '', passkeyLabel(key.name)));
    if (account.newIds.has(key.id)) label.append(node('span', 'new-key', t('New')));
    const description = node('span');
    const dot = node('i', key.backedUp ? 'key-status synced' : 'key-status');
    dot.setAttribute('aria-hidden', 'true');
    description.append(dot, key.backedUp ? t('Synced') : t('On one device'));
    const date = passkeyDate(key.createdAt, pageLocale());
    if (date) description.append(' ', node('i', 'key-date', t('· Added {date}', { date })));
    detail.append(label, description);
    row.append(tick, detail);
    return row;
  }

  function googleFirst(account) {
    return account.rows?.length === 0 && account.session.signInMethod === 'google' &&
      account.settings?.googleEnabled === true && account.methods?.googleLinked === true;
  }

  function canAdd(account) {
    return supported && !account.loading && (account.rows?.length > 0 || googleFirst(account) &&
      !account.needsProof && freshSession(account.session.createdAt, 0) !== false);
  }

  function drawRows(account, addedId) {
    keySky.replaceChildren();
    const loading = account.loading;
    const rows = loading ? null : account.rows;
    ways.setAttribute('aria-busy', String(loading));
    if (loading) keys.setAttribute('aria-hidden', 'true');
    else keys.removeAttribute('aria-hidden');
    keys.hidden = !loading && !rows?.length;
    keySky.hidden = !rows;
    byId('keys-count').textContent = !rows ? ''
      : rows.length === 1 ? t('{count} passkey', { count: 1 }) : t('{count} passkeys', { count: rows.length });
    byId('ways-callout').hidden = rows?.length !== 1;
    if (rows?.length === 1) {
      byId('ways-warning').textContent = rows[0].backedUp
        ? t('It’s synced to your other devices. Add a backup somewhere else in case you lose access to your password manager.')
        : t('It lives on one device. If that device is lost or reset, you can’t sign in. Add a backup on another device.');
    }
    if (loading) {
      const placeholder = node('li', 'key-skeleton');
      placeholder.append(node('span', 'sk'), node('span', 'sk'));
      keys.replaceChildren(placeholder, placeholder.cloneNode(true));
    } else {
      keys.replaceChildren(...(rows || []).map(key => keyRow(key, account, addedId)));
    }
    if (rows) chart(rows.length, canAdd(account), !!addedId);
    renderWays(account);
  }

  function renderWays(account) {
    const { rows, loading, mode, cooldown, feedback, session } = account;
    const confirm = mode === 'confirm';
    const phase = phases(mode);
    const available = canAdd(account);
    const count = loading ? undefined : rows?.length;
    // Only the zero-key Google exception changes the shape of a populated chart without changing rows.
    if (count < 3 && !!byId('key-plus') !== available) chart(count, available, false);
    const googleStale = supported && !loading && googleFirst(account) && !available;
    const method = session.signInMethod;
    const empty = method === 'google' ? t('No passkeys yet. You sign in with Google.')
      : method === 'whatsapp' ? t('No passkeys yet. You sign in with WhatsApp.') : t('No passkeys yet.');
    const note = loading ? '' : !rows ? t('Couldn’t load your passkeys.')
      : confirm ? t('First, confirm it’s you with a passkey you already have.')
      : !supported ? t('Open this page in an up-to-date Safari, Chrome, Edge or Firefox to add a passkey.')
      : count === 0 ? empty : '';
    const defaultSpeech = loading ? ['', 'work'] : !rows ? ['', 'hmm']
      : !supported ? [t('This browser can’t use passkeys.'), 'hmm']
      : googleStale ? [googleOld(), 'work']
      : count === 0 ? ['', 'wave']
      : count > 1 ? [t('You have {count} ways in.', { count }), 'wave']
      : account.arrived && session.signInMethod === 'passkey' && freshSession(session.createdAt, 20000)
        ? [t('You just made your passkey, so this takes one step.'), 'wave']
        : [t('One passkey is one way in. Let’s add a backup.'), 'wave'];
    const speech = phase ? [phase[1], 'work'] : feedback || (confirm ? [confirmSpeech(), 'work'] : defaultSpeech);
    say(...speech);
    byId('ways-note').textContent = note;
    byId('ways-note').hidden = !note;
    byId('ways-actions').hidden = !available;
    byId('add-label').textContent = phase?.[0] || (confirm ? t('Confirm with a passkey')
      : count === 1 ? t('Add a backup passkey') : t('Add a passkey'));
    add.toggleAttribute('data-busy', !!phase);
    byId('add-spin').hidden = !phase;
    byId('not-now').hidden = !confirm;
    byId('create-hint').hidden = mode !== 'creating';
    byId('add-wait').hidden = !cooldown;
    byId('add-wait').textContent = cooldown ? t('Try again in {seconds} s', { seconds: cooldown }) : '';
    byId('retry-list').hidden = loading || !!rows;
    controls();
  }

  function clearAccount() {
    clearInterval(current?.rateTimer);
    clearTimeout(current?.expiryTimer);
    clearTimeout(photoTimer);
    waiting = busy = false;
    current = null;
    keys.replaceChildren();
    keySky.replaceChildren();
    byId('keys-count').textContent = '';
    byId('host').hidden = ways.hidden = byId('account-session').hidden = true;
    workspace.hidden = true;
    workspace.removeAttribute('href');
    byId('google-status').hidden = byId('google-actions').hidden = connect.hidden = disconnect.hidden = true;
    byId('google-status').textContent = '';
    say('', 'work');
    name.textContent = monogram.textContent = '';
    file.value = '';
    languages.removeAttribute('aria-busy');
    showLanguage(null);
    preview(null);
  }

  // `message` is a function: it is said in the browser's language, once the page speaks it again.
  function signedOut(message = () => '', focus = false) {
    generation++;
    clearAccount();
    speak();
    show('signed-out', focus);
    announce(message());
  }

  function userId(details) {
    const id = details?.user?.id;
    return typeof id === 'string' && id.trim() ? id : null;
  }

  function accountNotice() {
    const feedback = new URLSearchParams(window.location.search).get('google');
    const notices = new Map([
      ['connected', [t('Google connected.'), 'wave']],
      ['conflict', [t('That Google account could not be linked.'), 'fail', 'oops']],
      ['failed', [t('Could not connect Google. Try again.'), 'fail', 'oops']],
    ]);
    if (!notices.has(feedback)) return null;
    const url = new URL(window.location.href);
    url.searchParams.delete('google');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    return notices.get(feedback);
  }

  async function load({ focus = false, notice = null, expectedId } = {}) {
    const turn = ++generation;
    clearAccount();
    show('loading');
    announce('');
    try {
      const details = await read(await call('/api/auth/get-session'));
      if (generation !== turn) return;
      if (details === null) return signedOut(expectedId ? endedMessage : undefined, focus);
      const id = userId(details);
      if (!id || !details.session || details.session.userId !== id) throw new Error();
      speak(details.user.locale);
      const given = typeof details.user.name === 'string' && details.user.name.trim();
      // Every new account starts with this name: the page's words for it, not the person's.
      personName(given === 'Automagik user' ? '' : given);
      const account = {
        id, session: details.session, detectedLocale: details.user.detectedLocale, rows: null, loading: true, newIds: new Set(),
        arrived: window.location.hash === '#ways-in',
        mode: 'ready', feedback: accountNotice() || (expectedId === id && notice ? [notice(), 'hmm'] : null),
        needsProof: false, cooldown: 0, settings: null, methods: null, uncertain: false,
      };
      current = account;
      preview(safePath(details.user.image));
      showLanguage(details.user.locale, details.user.detectedLocale);
      show('profile', focus);
      byId('host').hidden = ways.hidden = byId('account-session').hidden = false;
      if (focus) window.scrollTo(0, 0);
      const loading = Promise.all([loadList(account), loadConfig(account), loadMethods(account)]);
      if (!focus && account.arrived) focusWays(ways);
      await loading;
    } catch (error) {
      if (generation !== turn) return;
      if (error.status === 401) return signedOut(endedMessage, focus);
      clearAccount();
      show('retry');
      announce(t('Could not load your account. Try again.'), true);
    }
  }

  function focusWays(target) {
    target.focus({ preventScroll: true });
    ways.scrollIntoView({ block: 'start' });
  }

  function isPasskey(key) {
    return typeof key?.id === 'string' && key.id.length > 0 && typeof key.backedUp === 'boolean';
  }

  async function loadList(account, focus = false) {
    account.loading = true;
    drawRows(account);
    try {
      const list = await read(await call('/api/auth/passkey/account/list'));
      if (current !== account) return;
      if (!Array.isArray(list) || !list.every(isPasskey)) throw new Error();
      account.rows = [...new Map(list.map(key => [key.id, key])).values()];
      account.newIds = new Set(account.rows.map(key => key.id).filter(id => account.newIds.has(id)));
      account.uncertain = false;
    } catch (error) {
      if (current !== account) return;
      if (error.status === 401) return signedOut(endedMessage, true);
      account.rows = null;
    }
    account.loading = false;
    drawRows(account);
    scheduleExpiry(account);
    if (focus) focusWays(account.rows ? ways : byId('retry-list'));
    else if (account.arrived && document.activeElement === ways) ways.scrollIntoView({ block: 'start' });
  }

  function scheduleExpiry(account) {
    clearTimeout(account.expiryTimer);
    if (!canAdd(account) || !googleFirst(account) || !freshSession(account.session.createdAt, 0)) return;
    const delay = +new Date(account.session.createdAt) + 300000 - Date.now();
    account.expiryTimer = setTimeout(() => {
      if (current === account) renderWays(account);
    }, Math.max(0, delay));
  }

  function renderMethods(account) {
    const enabled = account.settings?.googleEnabled === true && !!account.methods;
    const googleLinked = account.methods?.googleLinked === true;
    const domain = account.methods?.verifiedDomain ?? account.methods?.linkedVerifiedDomain;
    const google = byId('google-status');
    google.textContent = googleLinked ? (domain ? t('Google connected · {domain}', { domain }) : t('Google connected')) : t('Google available');
    google.hidden = !enabled;
    connect.hidden = !enabled || googleLinked || account.session.signInMethod !== 'passkey';
    disconnect.hidden = !enabled || !googleLinked;
    byId('google-actions').hidden = connect.hidden && disconnect.hidden;
    renderWays(account);
    scheduleExpiry(account);
  }

  async function loadConfig(account) {
    try {
      const settings = await read(await call('/api/id/config'));
      if (current !== account) return;
      account.settings = settings;
      if (settings?.workspaceConnectionsUrl) {
        const url = new URL(settings.workspaceConnectionsUrl);
        if (url.protocol === 'https:' && !url.username && !url.password) {
          workspace.href = url.href;
          workspace.hidden = false;
        }
      }
    } catch { /* The optional controls can be absent while the list is usable. */ }
    if (current === account) renderMethods(account);
  }

  async function loadMethods(account) {
    try {
      const methods = await read(await call('/api/id/account/methods'));
      if (current !== account) return;
      account.methods = methods;
    } catch (error) {
      if (current !== account) return;
      if (error.status === 401) return signedOut(endedMessage, true);
    }
    renderMethods(account);
  }

  async function changeGoogle(button, action, failure) {
    const account = current;
    if (!account || busy || button.hidden) return;
    busy = true;
    controls();
    try {
      await action(account);
    } catch {
      if (current === account) {
        account.feedback = [failure, 'fail', 'oops'];
        renderWays(account);
      }
    } finally {
      if (current === account) {
        busy = false;
        controls();
      }
    }
  }

  connect.addEventListener('click', () => changeGoogle(connect, async account => {
    const response = await post('/api/auth/google/link');
    if (current !== account) return;
    if (response.status === 401) return signedOut(endedMessage, true);
    if (response.status === 403) {
      account.feedback = [t('Sign in again with a passkey before connecting Google.'), 'fail', 'oops'];
      return renderWays(account);
    }
    const url = new URL((await read(response)).url);
    if (current !== account) return;
    if (url.protocol !== 'https:' || url.host !== 'accounts.google.com' || url.username ||
        url.password || url.pathname !== '/o/oauth2/v2/auth') throw new Error();
    window.location.assign(url.href);
  }, t('Could not connect Google. Try again.')));

  disconnect.addEventListener('click', () => changeGoogle(disconnect, async account => {
    const response = await post('/api/auth/google/unlink');
    if (current !== account) return;
    if (response.status === 401) return signedOut(endedMessage, true);
    if (response.status === 403 || response.status === 409) {
      account.feedback = [response.status === 403 ? t('Sign in again before disconnecting Google.')
        : t('Add a passkey before disconnecting Google.'), 'fail', 'oops'];
      return renderWays(account);
    }
    await read(response);
    if (current !== account) return;
    account.feedback = [t('Google disconnected.'), 'wave'];
    if (account.methods) account.methods = {
      ...account.methods, googleLinked: false, verifiedDomain: null, linkedVerifiedDomain: null,
      linkedDomainVerifiedAt: null,
    };
    renderMethods(account);
    await loadMethods(account);
  }, t('Could not disconnect Google. Try again.')));

  function rateLimit(account, seconds) {
    const until = Date.now() + seconds * 1000;
    account.cooldown = seconds;
    account.rateTimer = setInterval(() => {
      account.cooldown = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (!account.cooldown) {
        clearInterval(account.rateTimer);
        account.feedback = null;
      }
      renderWays(account);
    }, 1000);
  }

  async function confirmationFailed(account, error) {
    if (error.status !== 401) throw error;
    const details = await read(await call('/api/auth/get-session'));
    if (current !== account) return;
    if (!details) return signedOut(endedMessage, true);
    if (userId(details) !== account.id) return load({ focus: true });
    // A rejected credential can return 401 while the account session is still valid.
    throw Object.assign(new Error('Passkey confirmation refused'), { status: 400 });
  }

  async function startAdd(event) {
    const account = current;
    if (!account || busy || account.cooldown || !canAdd(account)) {
      if (account) renderWays(account);
      return;
    }
    const initiatingId = event.currentTarget.id;
    const startingUserId = account.id;
    const confirm = account.mode === 'confirm';
    if (account.rows.length && !confirm && (account.needsProof || account.session.signInMethod !== 'passkey' ||
        !freshSession(account.session.createdAt, 20000))) {
      account.mode = 'confirm';
      account.feedback = null;
      renderWays(account);
      add.focus({ preventScroll: true });
      return;
    }
    busy = true;
    account.feedback = null;
    try {
      if (confirm) {
        account.mode = 'confirming';
        renderWays(account);
        const options = await read(await call('/api/auth/passkey/generate-authenticate-options'));
        if (current !== account) return;
        const credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
        if (current !== account) return;
        const confirmed = await read(await post('/api/auth/passkey/verify-authentication', {
          response: credentialJSON(credential),
        })).catch(error => confirmationFailed(account, error));
        if (current !== account) return;
        if (!userId(confirmed)) throw new Error('Passkey confirmation has no account');
        if (confirmed.user.id !== startingUserId) {
          return await load({ focus: true, expectedId: confirmed.user.id, notice: switchedMessage });
        }
        if (confirmed.session?.userId !== startingUserId || confirmed.session.signInMethod !== 'passkey') throw new Error();
        account.session = confirmed.session;
        account.needsProof = false;
        renderMethods(account);
      }

      account.mode = 'creating';
      renderWays(account);
      if (account.uncertain) {
        await loadList(account);
        if (current !== account) return;
        if (!account.rows) throw new Error();
        if (account.rows.length && account.session.signInMethod !== 'passkey') {
          account.mode = 'confirm';
          account.feedback = [confirmSpeech(), 'work'];
          return;
        }
      }
      const options = await read(await call('/api/auth/passkey/add/generate-register-options'));
      if (current !== account) return;
      const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
      if (current !== account) return;
      const addedName = passkeyName(credential?.authenticatorAttachment, navigator.userAgent);
      account.mode = 'saving';
      renderWays(account);
      const row = await read(await post('/api/auth/passkey/add/verify-registration', {
        response: credentialJSON(credential), ...(addedName ? { name: addedName } : {}),
      }));
      if (current !== account) return;
      if (!isPasskey(row)) throw new Error();
      const before = account.rows.length;
      const exists = account.rows.some(key => key.id === row.id);
      if (!exists) account.rows.push(row);
      account.newIds.add(row.id);
      const count = account.rows.length;
      account.mode = 'ready';
      account.feedback = [before === 0 ? t('Passkey added. Sign in with it when a device or app asks for a passkey.')
        : before === 1 ? t('Backup saved. You have {count} ways in now!', { count })
        : t('Passkey saved. You have {count} ways in now!', { count }), 'jump'];
      drawRows(account, exists ? undefined : row.id);
      scheduleExpiry(account);
    } catch (error) {
      if (current !== account) return;
      const creating = account.mode !== 'confirming';
      const wasSaving = account.mode === 'saving';
      account.mode = 'ready';
      if (error.status === 401) return signedOut(endedMessage, true);
      if (error.status === 403 && error.code === 'SESSION_NOT_FRESH' && creating) {
        account.needsProof = true;
        if (account.rows.length) account.mode = 'confirm';
        account.feedback = account.rows.length ? [t('It’s been a few minutes. Confirm it’s you first.'), 'work'] : [googleOld(), 'work'];
      } else if (error.status === 429) {
        account.feedback = [t('Too many tries. Take a short break.'), 'fail', 'oops'];
        rateLimit(account, error.wait);
      } else if (['NotAllowedError', 'AbortError'].includes(error.name)) {
        account.feedback = [t('Cancelled. Nothing was added.'), 'hmm'];
      } else if (creating && error.name === 'InvalidStateError') {
        account.feedback = [t('This device already has your passkey. Save the backup somewhere else.'), 'fail', 'oops'];
      } else if (error.network) {
        account.uncertain ||= wasSaving;
        account.feedback = [t('Can’t reach Automagik. Check your connection.'), 'fail', 'oops'];
      } else {
        account.uncertain ||= wasSaving && (!error.status || error.status >= 500);
        account.feedback = [creating ? t('The passkey wasn’t saved. Try again.') : t('That passkey didn’t work here. Try again.'), 'fail', 'oops'];
      }
    } finally {
      if (current === account) {
        busy = false;
        renderWays(account);
        const target = byId(initiatingId);
        if (target && !target.disabled && !target.closest('[hidden]')) target.focus({ preventScroll: true });
        else if (!add.disabled && canAdd(account)) add.focus({ preventScroll: true });
      }
    }
  }

  add.addEventListener('click', startAdd);
  byId('not-now').addEventListener('click', () => {
    if (!current || busy) return;
    current.mode = 'ready';
    current.feedback = null;
    renderWays(current);
    add.focus({ preventScroll: true });
  });
  byId('retry-list').addEventListener('click', () => {
    if (current && !current.loading && !busy) void loadList(current, true);
  });

  function waitToRetry(response) {
    const seconds = Number(response.headers.get('x-retry-after'));
    const wait = Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(60, seconds) : 60;
    waiting = true;
    announce(wait === 1 ? t('Too many photo changes. Try again in {count} second.', { count: wait })
      : t('Too many photo changes. Try again in {count} seconds.', { count: wait }), true);
    const message = status.textContent;
    photoTimer = window.setTimeout(() => {
      waiting = false;
      controls();
      if (status.textContent === message) announce(t('You can try again now.'));
    }, wait * 1000);
  }

  function decodePhoto(selected) {
    if (typeof createImageBitmap === 'function') return createImageBitmap(selected);
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reader.onabort = reject;
      reader.onload = () => {
        const photo = new Image();
        photo.onload = () => resolve(photo);
        photo.onerror = reject;
        photo.src = reader.result;
      };
      reader.readAsDataURL(selected);
    });
  }

  async function shrinkPhoto(source) {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return null;
    const width = source.naturalWidth ?? source.width;
    const height = source.naturalHeight ?? source.height;
    const longest = Math.max(width, height);
    const encodings = [
      ['image/webp', [0.86, 0.76, 0.64, 0.52]],
      ['image/jpeg', [0.84, 0.72, 0.58]],
    ];
    let previousEdge = 0;
    for (const limit of [512, 384, 256, 192]) {
      const edge = Math.min(limit, longest);
      if (edge === previousEdge) continue;
      previousEdge = edge;
      canvas.width = Math.max(1, Math.round(width * edge / longest));
      canvas.height = Math.max(1, Math.round(height * edge / longest));
      context.drawImage(source, 0, 0, canvas.width, canvas.height);

      for (const [type, qualities] of encodings) {
        if (type === 'image/jpeg') {
          context.globalCompositeOperation = 'destination-over';
          context.fillStyle = 'white';
          context.fillRect(0, 0, canvas.width, canvas.height);
        }
        for (const quality of qualities) {
          const blob = await new Promise(resolve => canvas.toBlob(resolve, type, quality));
          if (blob && allowedTypes.has(blob.type) && blob.size > 0 && blob.size <= maxBytes) return blob;
          // Unsupported encoders return PNG, whose size does not depend on quality.
          if (blob?.type === 'image/png') break;
        }
      }
    }
    return null;
  }

  async function changePhoto(selected) {
    const account = current;
    if (!account || busy || waiting) return;
    if (selected && (!allowedTypes.has(selected.type) || !selected.size)) return announce(invalidPhoto(), true);
    if (selected?.size > maxInputBytes) return announce(largePhoto(), true);
    busy = true;
    controls();
    try {
      if (selected?.size > maxBytes) {
        announce(t('Shrinking photo…'));
        let source;
        try {
          source = await decodePhoto(selected);
        } catch {
          if (current === account) announce(invalidPhoto(), true);
          return;
        }
        let shrunk;
        try {
          shrunk = await shrinkPhoto(source);
        } finally {
          source.close?.();
        }
        if (current !== account) return;
        if (!shrunk) return announce(largePhoto(), true);
        selected = shrunk;
      }
      announce(selected ? t('Uploading photo…') : t('Removing photo…'));
      const response = await call('/api/id/avatar', selected ? {
        method: 'PUT', headers: { 'Content-Type': selected.type }, body: selected,
      } : { method: 'DELETE' });
      if (current !== account) return;
      if (response.status === 401) return signedOut(endedMessage, true);
      if (response.status === 429) return waitToRetry(response);
      if (response.status === 413) return announce(largePhoto(), true);
      if ([400, 415].includes(response.status)) return announce(invalidPhoto(), true);
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (current !== account) return;
      const path = safePath(result?.picture);
      if (selected ? !path : result?.picture !== null) throw new Error();
      preview(path);
      announce(selected ? t('Profile picture updated.') : t('Profile picture removed.'));
      return true;
    } catch {
      if (current === account) {
        announce(selected ? t('Could not upload the photo. Try again.') : t('Could not remove the photo. Try again.'), true);
      }
    } finally {
      if (current === account) {
        busy = false;
        controls();
      }
    }
  }

  // The same account in the page's new language. What the host said last is not said again.
  function redraw(account) {
    account.feedback = null;
    personName(person);
    preview(picture);
    drawRows(account);
    renderMethods(account);
  }

  async function changeLanguage(choice) {
    const account = current;
    const wanted = choice.dataset.locale || null;
    if (!account || busy || wanted === language) return;
    busy = true;
    controls();
    languages.setAttribute('aria-busy', 'true');
    announce(t('Saving language…'));
    try {
      const result = await read(await call('/api/id/locale', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locale: wanted }),
      }));
      if (current !== account) return;
      if (result?.locale !== wanted) throw new Error();
      if (speak(wanted)) redraw(account);
      showLanguage(wanted, account.detectedLocale);
      announce(t('Language set to {language}.', { language: choice.textContent }));
    } catch (error) {
      if (current !== account) return;
      if (error.status === 401) return signedOut(endedMessage, true);
      announce(error.status === 429
        ? error.wait === 1 ? t('Too many language changes. Try again in {count} second.', { count: 1 })
        : t('Too many language changes. Try again in {count} seconds.', { count: error.wait })
        : t('Could not save your language. Try again.'), true);
    } finally {
      if (current === account) {
        busy = false;
        languages.removeAttribute('aria-busy');
        controls();
        // Disabling the pressed button dropped its focus; give it back unless the person moved on.
        if (document.activeElement === document.body) choice.focus({ preventScroll: true });
      }
    }
  }

  for (const choice of choices) choice.addEventListener('click', () => changeLanguage(choice));
  choose.addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const selected = file.files?.[0];
    file.value = '';
    if (selected) void changePhoto(selected);
  });
  remove.addEventListener('click', async () => {
    if (await changePhoto()) choose.focus();
  });
  image.addEventListener('error', fallback);
  byId('pet').addEventListener('animationend', () => byId('pet').classList.remove('start'));
  signOut.addEventListener('click', async () => {
    const account = current;
    if (!account || busy) return;
    busy = true;
    controls();
    announce(t('Signing out…'));
    try {
      const response = await call('/api/auth/sign-out', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (current !== account) return;
      if (!response.ok && response.status !== 401) throw new Error();
      signedOut(() => t('Signed out.'), true);
    } catch {
      if (current === account) announce(t('Could not sign out. Try again.'), true);
    } finally {
      if (current === account) {
        busy = false;
        controls();
      }
    }
  });
  byId('retry-account').addEventListener('click', () => load());
  window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
  void load();
})();

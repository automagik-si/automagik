'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const card = byId('card');
  const name = byId('account-name');
  const image = byId('avatar-image');
  const monogram = byId('avatar-monogram');
  const file = byId('avatar-file');
  const choose = byId('choose-photo');
  const remove = byId('remove-photo');
  const signOut = byId('account-sign-out');
  const status = byId('account-status');
  const addPasskey = byId('add-passkey');
  const connect = byId('connect-google');
  const disconnect = byId('disconnect-google');
  const views = [...card.querySelectorAll('[data-view]')];
  const avatarPath = /^\/avatars\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const maxBytes = 256 * 1024;
  const maxInputBytes = 25 * 1024 * 1024;
  const invalidPhoto = 'Choose a valid PNG, JPEG or WebP image.';
  const largePhoto = 'Choose a photo no larger than 256 KiB.';
  let picture = null;
  let busy = false;
  let waiting = false;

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
    card.setAttribute('aria-busy', String(view === 'loading'));
    if (focus) byId('title').focus();
  }

  function controls() {
    choose.disabled = busy || waiting;
    remove.disabled = busy || waiting || !picture;
    for (const button of [signOut, addPasskey, connect, disconnect]) button.disabled = busy;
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
    choose.textContent = picture ? 'Change photo' : 'Choose photo';
    remove.hidden = !picture;
    controls();
  }

  function call(path, options) {
    return fetch(path, {
      credentials: 'include', cache: 'no-store', redirect: 'manual', ...options,
      headers: { Accept: 'application/json', ...options?.headers },
    });
  }

  function signedOut(message = '', focus = false) {
    name.textContent = '';
    monogram.textContent = '';
    preview(null);
    show('signed-out', focus);
    announce(message);
  }

  async function load() {
    show('loading');
    announce('');
    byId('account-methods').hidden = true;
    byId('workspace-connections').hidden = true;
    try {
      const response = await call('/api/auth/get-session');
      if (response.status === 401) return signedOut();
      if (!response.ok) throw new Error();
      const session = await response.json();
      if (!session?.user) return signedOut();
      const display = session.user.name?.trim() || 'Automagik user';
      name.textContent = display;
      monogram.textContent = Array.from(display)[0].toLocaleUpperCase();
      preview(safePath(session.user.image));
      show('profile');
      await loadMethods(session.session?.signInMethod);
      const feedback = new URLSearchParams(window.location.search).get('google');
      if (feedback) {
        window.history.replaceState(null, '', window.location.pathname);
        if (feedback === 'connected') announce('Google connected.');
        if (feedback === 'conflict') announce('That Google account could not be linked.', true);
        if (feedback === 'failed') announce('Could not connect Google. Try again.', true);
      }
    } catch {
      show('retry');
      announce('Could not load your account. Try again.', true);
    }
  }

  function post(path, body = {}) {
    return call(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  async function read(path) {
    const response = await call(path);
    return response.ok ? response.json() : null;
  }

  async function loadMethods(signInMethod) {
    const [config, methods] = await Promise.allSettled([
      read('/api/id/config'), read('/api/id/account/methods'),
    ]);
    const settings = config.status === 'fulfilled' ? config.value : null;
    if (settings?.workspaceConnectionsUrl) {
      try {
        const url = new URL(settings.workspaceConnectionsUrl);
        if (url.protocol === 'https:' && !url.username && !url.password) {
          const link = byId('workspace-link');
          link.href = url.href;
          link.textContent = 'Connect Workspace apps';
          byId('workspace-connections').hidden = false;
        }
      } catch { /* Malformed configuration has no link. */ }
    }
    if (methods.status !== 'fulfilled' || !methods.value) return;
    const { hasPasskey, passkeyCount, googleLinked, verifiedDomain } = methods.value;
    const count = passkeyCount === 1 ? '1 passkey' : `${passkeyCount} passkeys`;
    byId('passkey-count').textContent = count;
    const google = byId('google-status');
    const connected = verifiedDomain ? `Google connected · ${verifiedDomain}` : 'Google connected';
    google.textContent = googleLinked ? connected : 'Google available';
    google.hidden = !settings?.googleEnabled;
    connect.hidden = !settings?.googleEnabled || googleLinked || signInMethod !== 'passkey';
    disconnect.hidden = !settings?.googleEnabled || !googleLinked;
    const enrollmentSupported = !!window.PublicKeyCredential?.parseCreationOptionsFromJSON;
    const googleFirstPasskey = settings?.googleEnabled && signInMethod === 'google' && !hasPasskey;
    addPasskey.hidden = !enrollmentSupported || !(signInMethod === 'passkey' || googleFirstPasskey);
    byId('account-methods').hidden = false;
  }

  async function changeMethod(action, failure) {
    if (busy) return;
    busy = true;
    controls();
    announce('');
    try {
      await action();
    } catch (error) {
      announce(error.name === 'NotAllowedError' ? 'Passkey setup cancelled.' : failure, true);
    } finally {
      busy = false;
      controls();
    }
  }

  connect.addEventListener('click', () => changeMethod(async () => {
    const response = await post('/api/auth/google/link');
    if (response.status === 401) return signedOut('Your session ended. Sign in again.', true);
    if (response.status === 403) {
      return announce('Sign in again with a passkey before connecting Google.', true);
    }
    if (!response.ok) throw new Error();
    const url = new URL((await response.json()).url);
    if (url.protocol !== 'https:' || url.host !== 'accounts.google.com' || url.username ||
        url.password || url.pathname !== '/o/oauth2/v2/auth') throw new Error();
    window.location.assign(url.href);
  }, 'Could not connect Google. Try again.'));

  disconnect.addEventListener('click', () => changeMethod(async () => {
    const response = await post('/api/auth/google/unlink');
    if (response.status === 401) return signedOut('Your session ended. Sign in again.', true);
    if (response.status === 403) {
      return announce('Sign in again before disconnecting Google.', true);
    }
    if (response.status === 409) {
      return announce('Add a passkey before disconnecting Google.', true);
    }
    if (!response.ok) throw new Error();
    await load();
    announce('Google disconnected.');
  }, 'Could not disconnect Google. Try again.'));

  addPasskey.addEventListener('click', () => changeMethod(async () => {
    const options = await call('/api/auth/passkey/add/generate-register-options');
    if (options.status === 401) return signedOut('Your session ended. Sign in again.', true);
    if (options.status === 403) return announce('Sign in again before adding a passkey.', true);
    if (!options.ok) throw new Error();
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(await options.json());
    const credential = await navigator.credentials.create({ publicKey });
    if (!credential) throw new Error();
    const response = await post('/api/auth/passkey/add/verify-registration', {
      response: credential.toJSON(),
    });
    if (response.status === 403) return announce('Sign in again before adding a passkey.', true);
    if (!response.ok) throw new Error();
    await load();
    announce('Passkey added. Sign in with it when a device or app asks for a passkey.');
  }, 'Could not add the passkey. Try again.'));

  function waitToRetry(response) {
    const seconds = Number(response.headers.get('x-retry-after'));
    const wait = Number.isSafeInteger(seconds) && seconds > 0 ? Math.min(60, seconds) : 60;
    waiting = true;
    announce(`Too many photo changes. Try again in ${wait} ${wait === 1 ? 'second' : 'seconds'}.`, true);
    const message = status.textContent;
    window.setTimeout(() => {
      waiting = false;
      controls();
      if (status.textContent === message) announce('You can try again now.');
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
    if (busy || waiting) return;
    if (selected && (!allowedTypes.has(selected.type) || !selected.size)) return announce(invalidPhoto, true);
    if (selected?.size > maxInputBytes) return announce(largePhoto, true);
    busy = true;
    controls();
    try {
      if (selected?.size > maxBytes) {
        announce('Shrinking photo…');
        let source;
        try {
          source = await decodePhoto(selected);
        } catch {
          return announce(invalidPhoto, true);
        }
        let shrunk;
        try {
          shrunk = await shrinkPhoto(source);
        } finally {
          source.close?.();
        }
        if (!shrunk) return announce(largePhoto, true);
        selected = shrunk;
      }
      announce(selected ? 'Uploading photo…' : 'Removing photo…');
      const response = await call('/api/id/avatar', selected ? {
        method: 'PUT', headers: { 'Content-Type': selected.type }, body: selected,
      } : { method: 'DELETE' });
      if (response.status === 401) return signedOut('Your session ended. Sign in again.', true);
      if (response.status === 429) return waitToRetry(response);
      if (response.status === 413) return announce(largePhoto, true);
      if ([400, 415].includes(response.status)) return announce(invalidPhoto, true);
      if (!response.ok) throw new Error();
      const result = await response.json();
      const path = safePath(result?.picture);
      if (selected ? !path : result?.picture !== null) throw new Error();
      preview(path);
      announce(selected ? 'Profile picture updated.' : 'Profile picture removed.');
      return true;
    } catch {
      announce(selected ? 'Could not upload the photo. Try again.' : 'Could not remove the photo. Try again.', true);
    } finally {
      busy = false;
      controls();
    }
  }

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
  signOut.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    controls();
    announce('Signing out…');
    try {
      const response = await call('/api/auth/sign-out', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok && response.status !== 401) throw new Error();
      signedOut('Signed out.', true);
    } catch {
      announce('Could not sign out. Try again.', true);
    } finally {
      busy = false;
      controls();
    }
  });
  byId('retry-account').addEventListener('click', load);
  window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
  void load();
})();

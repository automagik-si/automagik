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
  const views = [...card.querySelectorAll('[data-view]')];
  const avatarPath = /^\/avatars\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/;
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const maxBytes = 256 * 1024;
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
    signOut.disabled = busy;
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
      credentials: 'include', cache: 'no-store', ...options,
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
    } catch {
      show('retry');
      announce('Could not load your account. Try again.', true);
    }
  }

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

  async function changePhoto(selected) {
    if (busy || waiting) return;
    busy = true;
    controls();
    announce(selected ? 'Uploading photo…' : 'Removing photo…');
    try {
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
    if (!selected) return;
    if (!allowedTypes.has(selected.type) || !selected.size) return announce(invalidPhoto, true);
    if (selected.size > maxBytes) return announce(largePhoto, true);
    void changePhoto(selected);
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

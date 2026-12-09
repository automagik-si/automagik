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

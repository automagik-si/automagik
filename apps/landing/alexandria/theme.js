// Runs before the page paints (a plain script in the head, not a module), so a visitor who chose
// Day never sees a flash of Night. Night is the default; the choice lives in localStorage under
// the key alexandria.js writes when the header switch is pressed.
(function () {
  var theme = 'night'
  try {
    if (localStorage.getItem('alexandria-theme') === 'day') theme = 'day'
  } catch (error) {
    // Storage is blocked (a private window, a strict setting): the page stays in Night.
  }
  document.documentElement.dataset.theme = theme
})()

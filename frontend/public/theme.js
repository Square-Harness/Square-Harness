// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The chosen theme and ink, set before the page is first drawn: the app's code sets them again once loaded
// (store.ts, applyTheme, which this mirrors) and follows later changes. A shared conversation keeps its own.
;(function () {
  if (/^\/s(?:\/|$)/.test(location.pathname)) return
  try {
    var theme = localStorage.getItem('square-theme')
    theme = theme === 'light' ? 'white' : theme === 'dark' ? 'blue' : theme
    // Never chosen: Black. Following the system: Blue when it is dark, Paper when it is light.
    if (theme === 'system') theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'blue' : 'paper'
    else if (['blue', 'black', 'white', 'paper'].indexOf(theme) < 0) theme = 'black'
    var ink = localStorage.getItem('square-ink')
    ink = ink === 'violet' ? 'plum' : ink === 'rust' ? 'sepia' : ink
    document.documentElement.dataset.theme = theme
    if (ink && ink !== 'blue-black') document.documentElement.dataset.ink = ink
  } catch (error) { /* no storage: the system's theme until the app has loaded */ }
})()

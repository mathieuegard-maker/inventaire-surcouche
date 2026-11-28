// public/theme-init.js
// Applique immédiatement le thème mémorisé avant le premier rendu (évite tout flash et permet une CSP script-src 'self' stricte).
try {
  var savedTheme = localStorage.getItem('biblio_theme_v2');
  if (savedTheme) {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
} catch (_err) {
  // localStorage indisponible (navigation privée stricte)
}

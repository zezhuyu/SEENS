// iOS Safari zooms into a focused text field. In the home-screen app, cap the zoom only while a
// field is being touched or focused, so pinch-zoom elsewhere is untouched.
(function () {
  if (navigator.standalone !== true) return;
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const original = meta.content;
  const capped = original + ', maximum-scale=1';
  const FIELD = 'textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=submit])';
  let timer;
  const restore = () => { clearTimeout(timer); if (meta.content === capped) meta.content = original; };
  const prepare = event => {
    if (event.touches && event.touches.length > 1) return restore();
    if (!event.target.matches || !event.target.matches(FIELD) || (window.visualViewport && window.visualViewport.scale > 1.01)) return;
    if (meta.content === original) meta.content = capped;
    clearTimeout(timer);
    // A touch can turn into a scroll without ever focusing the field.
    if (event.type === 'touchstart') timer = setTimeout(restore, 750);
  };
  document.addEventListener('touchstart', prepare, { capture: true, passive: true });
  document.addEventListener('focus', prepare, true);
  document.addEventListener('blur', restore, true);
  document.addEventListener('touchcancel', restore, { passive: true });
  window.addEventListener('pagehide', restore);
})();

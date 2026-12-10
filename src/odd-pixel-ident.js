/* Odd Pixel startup ident: drop-in for any web / Electron app.
 *
 * Same spec as the approved Godot version (Slide Match, scripts/ui/studio_ident.gd):
 * Void background; the full Bone square holds, then its corner pixel breaks
 * away up and to the right (ease-out cubic), turning signal orange, and lands
 * 8 units off the corner; logo fades, then the background. Tap / click / key skips.
 *
 * Use: load it as early as possible (first thing in <body>, or import it first
 * in the entry module). It covers the page immediately and removes itself.
 *   a classic script tag with src="odd-pixel-ident.js"  (first child of body)
 *   or paste this file into an inline script tag         (single-file builds)
 *   import './odd-pixel-ident.js';                       (module / bundler)
 * window.oddPixelIdent is a Promise that resolves when it has gone.
 *
 * Skipped automatically under test automation (navigator.webdriver; add
 * ?ident to force it there) and with ?noident in the URL. Reduced motion: the landed mark shows, then fades.
 * Font: Space Grotesk Bold if the page has it, else the system sans.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.oddPixelIdent) return;   // only once per page

  // --- Tuning (keep in step with studio_ident.gd) ---------------------------
  var POP_DELAY = 0.6;        // seconds the full square holds
  var POP_TIME = 0.32;        // break-away duration
  var POP_EASE = 3.0;         // ease-out power
  var COLOUR_SHARE = 0.35;    // part of the move over which Bone turns signal
  var MAX_STEP = 1 / 30;      // clamp per-frame time (start-up hitches)
  var WARMUP_FRAMES = 3;      // frames before the clock starts
  var HOLD_AFTER = 1.0;       // seconds after landing before fading
  var FADE_TIME = 0.6;
  var SKIP_FADE_TIME = 0.2;
  var LOGO_FADE_SHARE = 0.4;  // logo fades first, then the background
  var FONT_WAIT_MS = 400;     // longest wait for Space Grotesk before starting
  var VOID = '#0E0E10', BONE = [242, 241, 236], SIGNAL = [255, 90, 31];

  var skip = false;
  try {
    var q = location.search;
    skip = (navigator.webdriver === true && !/[?&]ident\b/.test(q)) || /[?&]noident\b/.test(q);
  } catch (e) { /* ignore */ }
  if (skip) { window.oddPixelIdent = Promise.resolve(); return; }

  var reduced = false;
  try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }

  var done;
  window.oddPixelIdent = new Promise(function (r) { done = r; });

  var NS = 'http://www.w3.org/2000/svg';
  var root = document.createElement('div');
  root.setAttribute('aria-hidden', 'true');
  root.setAttribute('data-odd-pixel-ident', '');
  root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:' + VOID +
    ';display:flex;align-items:center;justify-content:center;cursor:default;' +
    'user-select:none;-webkit-user-select:none;touch-action:none;';
  // Sizes follow Slide Match (mark 200, gap 52, wordmark 74 on 720 wide).
  var col = document.createElement('div');
  col.style.cssText = '--m:clamp(96px,16vmin,200px);display:flex;flex-direction:column;' +
    'align-items:center;gap:calc(var(--m)*0.26);';
  var svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 128 128');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.style.cssText = 'width:var(--m);height:var(--m);overflow:visible;display:block;';
  var body = document.createElementNS(NS, 'path');
  body.setAttribute('d', 'M0 28 H80 V48 H100 V128 H0 Z');
  body.setAttribute('fill', 'rgb(' + BONE + ')');
  var px = document.createElementNS(NS, 'rect');
  px.setAttribute('width', '20');
  px.setAttribute('height', '20');
  svg.appendChild(body);
  svg.appendChild(px);
  var word = document.createElement('div');
  word.textContent = 'Odd\nPixel';
  word.style.cssText = 'white-space:pre;text-align:center;color:rgb(' + BONE + ');' +
    'font:700 calc(var(--m)*0.37)/0.88 "Space Grotesk",system-ui,-apple-system,"Segoe UI",sans-serif;' +
    'letter-spacing:-0.045em;';
  col.appendChild(svg);
  col.appendChild(word);
  root.appendChild(col);

  function mount() { (document.body || document.documentElement).appendChild(root); }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount, { once: true });

  var t = 0, frames = 0, last = 0, leaving = false, logoAlpha = 1, started = false;

  function draw() {
    var pop = Math.min(1, Math.max(0, (t - POP_DELAY) / POP_TIME));
    if (reduced) pop = 1;
    var e = 1 - Math.pow(1 - pop, POP_EASE);
    var x = 108 - 28 * (1 - e), y = 28 * (1 - e);
    // In the notch: overlap the body by 1 unit (left, bottom) so the square has no seam.
    var grow = pop <= 0 ? 1 : 0;
    px.setAttribute('x', String(x - grow));
    px.setAttribute('y', String(y));
    px.setAttribute('width', String(20 + grow));
    px.setAttribute('height', String(20 + grow));
    var c = Math.min(1, e / COLOUR_SHARE);
    px.setAttribute('fill', 'rgb(' + [0, 1, 2].map(function (i) {
      return Math.round(BONE[i] + (SIGNAL[i] - BONE[i]) * c);
    }) + ')');
    col.style.opacity = String(logoAlpha);
  }

  function leave(time) {
    if (leaving) return;
    leaving = true;
    var logoMs = time * LOGO_FADE_SHARE * 1000, bgMs = time * (1 - LOGO_FADE_SHARE) * 1000;
    var t0 = performance.now();
    (function fade(now) {
      var k = (now - t0) / logoMs;
      logoAlpha = Math.max(0, 1 - k);
      col.style.opacity = String(logoAlpha);
      root.style.opacity = String(k <= 1 ? 1 : Math.max(0, 1 - (now - t0 - logoMs) / bgMs));
      if (now - t0 < logoMs + bgMs) requestAnimationFrame(fade);
      else finish();
    })(t0);
  }

  function finish() {
    window.removeEventListener('pointerdown', onInput, true);
    window.removeEventListener('keydown', onInput, true);
    window.removeEventListener('touchstart', onInput, true);
    if (root.parentNode) root.parentNode.removeChild(root);
    done();
  }

  function onInput(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    if (!leaving) {
      t = Math.max(t, POP_DELAY + POP_TIME);
      draw();
      leave(SKIP_FADE_TIME);
    }
  }
  window.addEventListener('pointerdown', onInput, true);
  window.addEventListener('keydown', onInput, true);
  window.addEventListener('touchstart', onInput, { capture: true, passive: false });

  function tick(now) {
    if (leaving) return;
    frames++;
    if (frames > WARMUP_FRAMES) t += Math.min((now - last) / 1000, MAX_STEP);
    last = now;
    draw();
    if (t >= (reduced ? HOLD_AFTER : POP_DELAY + POP_TIME + HOLD_AFTER)) leave(FADE_TIME);
    else requestAnimationFrame(tick);
  }

  function start() {
    if (started) return;
    started = true;
    requestAnimationFrame(function (now) { last = now; tick(now); });
  }
  draw();
  // Start once Space Grotesk is ready (so the wordmark doesn't swap mid-ident),
  // or after FONT_WAIT_MS at most.
  try {
    if (document.fonts && document.fonts.load) {
      document.fonts.load('700 74px "Space Grotesk"').then(start, start);
      setTimeout(start, FONT_WAIT_MS);
    } else start();
  } catch (e) { start(); }
})();

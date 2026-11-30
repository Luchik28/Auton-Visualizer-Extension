// Webview UI for the Auton Visualizer. Talks to extension.js via postMessage.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  const canvas = $('field');
  const ctx = canvas.getContext('2d');
  const wrap = $('fieldWrap');
  const tooltip = $('tooltip');
  const coordsEl = $('coords');
  const scrub = $('scrub');
  const playBtn = $('play');
  const timeLabel = $('timeLabel');
  const routineSelect = $('routineSelect');
  const speedSel = $('speed');
  const summaryEl = $('summary');
  const emptyEl = $('empty');
  const mainEl = $('main');
  const fieldSel = $('fieldSel');
  const keyEl = $('key');

  const VIEW = 74.7; // half-size of the drawn area in inches (field is ±72, plus the walls)
  // Two kinds of points: places the robot drives to, and turns in place.
  const DRIVE_COLOR = '#4fc3f7';
  const TURN_COLOR = '#ce93d8';
  const KIND_COLORS = {
    start: '#ffffff',
    pose: DRIVE_COLOR,
    point: DRIVE_COLOR,
    turnHeading: TURN_COLOR,
    turnPoint: TURN_COLOR,
    swingHeading: TURN_COLOR,
    swingPoint: TURN_COLOR,
    invalid: '#ef5350',
  };
  const isTurn = (s) => s.kind === 'motion' && KIND_COLORS[s.type] === TURN_COLOR;
  const SPEED_STOPS = [
    [0, [63, 167, 255]],
    [0.3, [169, 112, 255]],
    [0.55, [255, 95, 162]],
    [0.8, [255, 179, 71]],
    [1, [249, 248, 113]],
  ];

  const saved = vscode.getState() || {};
  let model = null;
  let routine = null;
  let selStep = -1;
  let time = 0;
  let playing = false;
  let speed = saved.speed || 1;
  let lastTs = 0;
  let size = 300;
  let k = 1;
  let dpr = 1;
  let hits = [];
  let pathPts = [];
  let fieldImg = null;
  let fieldImgSrc = null;
  const imgCache = new Map(); // src -> Image, so switching match/skills doesn't flicker
  let lastMouse = null;
  let drag = null; // active pan / point drag (see the drag section)
  let flash = null; // { step, start }: a point pulsing because the editor cursor moved onto it
  let flashRunning = false;
  let lastFocus = -1; // last step focused from the editor, so typing on that line doesn't re-trigger it
  let tipPinned = false; // popup opened from the editor (not by hovering)
  const FLASH_MS = 1100;

  speedSel.value = String(speed);

  // ------------------------------------------------------------------ utils

  const RAD = Math.PI / 180;
  const norm360 = (a) => ((a % 360) + 360) % 360;
  const wrap180 = (a) => norm360(a + 180) - 180;
  const fmt = (n) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return '?';
    const r = Math.round(n * 10) / 10;
    return (Object.is(r, -0) ? 0 : r).toString();
  };
  const fmtA = (h) => (Number.isFinite(h) ? `${fmt(norm360(Math.round(h * 10) / 10))}°` : '?');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // View window (zoom / pan): centre (viewCx, viewCy) and half-size `half`, in field inches.
  let viewCx = 0;
  let viewCy = 0;
  let half = VIEW;
  let fitMode = !!saved.fit;
  const toScreen = (x, y) => [(x - viewCx + half) * k, (viewCy + half - y) * k];
  const toField = (sx, sy) => [sx / k - half + viewCx, viewCy + half - sy / k];

  function setView(cx, cy, h) {
    half = Math.max(8, Math.min(VIEW, h));
    const lim = VIEW - half;
    viewCx = Math.max(-lim, Math.min(lim, cx));
    viewCy = Math.max(-lim, Math.min(lim, cy));
    k = size / (2 * half);
    updateZoomButton();
  }

  function fitView() {
    if (!routine) return setView(0, 0, VIEW);
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    const add = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    };
    for (const s of routine.steps) {
      if (s.end) add(s.end.x, s.end.y);
      for (const p of s.samples || []) add(p[0], p[1]);
    }
    if (!Number.isFinite(x0)) return setView(0, 0, VIEW);
    const cfg = (model && model.config) || {};
    const pad = Math.max(cfg.robotWidth || 15, cfg.robotLength || 15) * 0.75 + 4;
    setView((x0 + x1) / 2, (y0 + y1) / 2, Math.max(x1 - x0, y1 - y0) / 2 + pad);
  }

  function updateZoomButton() {
    const btn = $('zoomBtn');
    if (!btn) return;
    const zoomed = half < VIEW - 0.01;
    btn.textContent = zoomed ? '⛶ Field' : '⊡ Fit';
    btn.title = zoomed ? 'Show the whole field' : 'Zoom to this routine (or scroll on the field to zoom, drag to pan)';
  }

  function speedColor(f) {
    f = Math.max(0, Math.min(1, f));
    for (let i = 1; i < SPEED_STOPS.length; i++) {
      const [p1, c1] = SPEED_STOPS[i];
      const [p0, c0] = SPEED_STOPS[i - 1];
      if (f <= p1) {
        const u = (f - p0) / (p1 - p0);
        return `rgb(${c0.map((c, j) => Math.round(c + (c1[j] - c) * u)).join(',')})`;
      }
    }
    return 'rgb(249,248,113)';
  }

  function stepColor(step) {
    return KIND_COLORS[step.type] || '#bbbbbb';
  }

  // ------------------------------------------------------------------ pose at time

  function poseAtTime(tm) {
    const tl = routine && routine.timeline;
    if (!tl || !tl.length) return null;
    if (tm <= tl[0][0]) return { x: tl[0][1], y: tl[0][2], h: tl[0][3], step: tl[0][4] };
    const last = tl[tl.length - 1];
    if (tm >= last[0]) return { x: last[1], y: last[2], h: last[3], step: last[4] };
    let lo = 0;
    let hi = tl.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (tl[mid][0] <= tm) lo = mid;
      else hi = mid;
    }
    const a = tl[lo];
    const b = tl[hi];
    const f = b[0] > a[0] ? (tm - a[0]) / (b[0] - a[0]) : 0;
    const jump = Math.hypot(b[1] - a[1], b[2] - a[2]) > 6; // e.g. after a timeout: don't slide across the field
    if (jump) return { x: a[1], y: a[2], h: a[3], step: a[4] };
    return { x: a[1] + (b[1] - a[1]) * f, y: a[2] + (b[2] - a[2]) * f, h: norm360(a[3] + wrap180(b[3] - a[3]) * f), step: a[4] };
  }

  // ------------------------------------------------------------------ layout

  function resize() {
    const width = wrap.clientWidth;
    const top = wrap.getBoundingClientRect().top + window.scrollY;
    const avail = window.innerHeight - top - 70; // leave room for the play bar
    const next = Math.max(160, Math.floor(Math.min(width, Math.max(avail, 260))));
    dpr = window.devicePixelRatio || 1;
    if (next === size && canvas.width === Math.round(next * dpr)) return;
    size = next;
    k = size / (2 * half);
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    draw();
  }

  // ------------------------------------------------------------------ drawing

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    hits = [];
    pathPts = [];
    drawField();
    if (!routine) return;
    drawPaths();
    drawStart();
    drawWaypoints();
    drawRobotAtTime();
  }

  function drawField() {
    ctx.fillStyle = '#1b1c1f';
    ctx.fillRect(0, 0, size, size);
    const [fx, fy] = toScreen(-72, 72);
    const fs = 144 * k;
    const tile = 24 * k;
    const [cx, cy] = toScreen(0, 0);
    if (fieldImg && fieldImg.complete && fieldImg.naturalWidth) {
      // The image may include the walls around the ±72 in playing field.
      const m = ((model && model.config && model.config.fieldImageMargin) || 0) * k;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(fieldImg, fx - m, fy - m, fs + 2 * m, fs + 2 * m);
      ctx.fillStyle = 'rgba(0,0,0,0.18)'; // slightly darker so the paths stand out
      ctx.fillRect(fx - m, fy - m, fs + 2 * m, fs + 2 * m);
      if (!m) {
        ctx.strokeStyle = '#9a9ba3';
        ctx.lineWidth = 2;
        ctx.strokeRect(fx, fy, fs, fs);
      }
    } else {
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 6; j++) {
          ctx.fillStyle = (i + j) % 2 ? '#3a3b40' : '#36373c';
          ctx.fillRect(fx + i * tile, fy + j * tile, tile, tile);
        }
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 1; i < 6; i++) {
        ctx.moveTo(fx + i * tile, fy);
        ctx.lineTo(fx + i * tile, fy + fs);
        ctx.moveTo(fx, fy + i * tile);
        ctx.lineTo(fx + fs, fy + i * tile);
      }
      ctx.stroke();
      // axes through the origin
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cx, fy);
      ctx.lineTo(cx, fy + fs);
      ctx.moveTo(fx, cy);
      ctx.lineTo(fx + fs, cy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = '#9a9ba3';
      ctx.lineWidth = 2;
      ctx.strokeRect(fx, fy, fs, fs);
    }
    // axis hints
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('+x →', fx + fs - 26, cy + 2);
    ctx.fillText('+y ↑', cx + 3, fy + 2);
  }

  function drawPaths() {
    const vmax = (routine.config && routine.config.maxVelocity) || 70;
    routine.steps.forEach((s, i) => {
      if (!s.samples || s.samples.length < 2) return;
      // Only the part the robot actually drives before the timeout.
      const cut = s.endTime - s.startTime;
      const smp = s.samples.filter((p) => p[4] <= cut + 1);
      if (smp.length < 2) return;
      const moved = smp.some((p) => Math.abs(p[0] - smp[0][0]) > 0.05 || Math.abs(p[1] - smp[0][1]) > 0.05);
      if (!moved) return; // turn in place: just the point
      const sel = i === selStep;
      const pts = smp.map((p) => toScreen(p[0], p[1]));
      for (let j = 0; j < pts.length; j += 2) pathPts.push({ sx: pts[j][0], sy: pts[j][1], step: i, sample: smp[j] });

      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (sel) {
        ctx.strokeStyle = 'rgba(255,255,255,0.28)';
        ctx.lineWidth = 10;
        ctx.beginPath();
        pts.forEach(([x, y], j) => (j ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
      }
      ctx.globalAlpha = selStep >= 0 && !sel ? 0.55 : 1;
      ctx.lineWidth = sel ? 4 : 3;
      ctx.setLineDash(s.forwards === false ? [7, 5] : []);
      let acc = 0;
      for (let j = 0; j < pts.length - 1; j++) {
        const [x0, y0] = pts[j];
        const [x1, y1] = pts[j + 1];
        ctx.strokeStyle = speedColor(smp[j][3] / vmax);
        ctx.lineDashOffset = -acc;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        acc += Math.hypot(x1 - x0, y1 - y0);
      }
      ctx.restore();
    });
  }

  function drawRobot(pose, opts) {
    if (!pose) return;
    const cfg = (model && model.config) || {};
    const w = (cfg.robotWidth || 15) * k;
    const l = (cfg.robotLength || 15) * k;
    const [sx, sy] = toScreen(pose.x, pose.y);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(pose.h * RAD);
    if (opts.fill) {
      ctx.fillStyle = opts.fill;
      ctx.fillRect(-w / 2, -l / 2, w, l);
    }
    ctx.strokeStyle = opts.stroke;
    ctx.lineWidth = opts.lineWidth || 1.5;
    ctx.strokeRect(-w / 2, -l / 2, w, l);
    // thick front edge + arrow
    ctx.lineWidth = (opts.lineWidth || 1.5) + 1.5;
    ctx.beginPath();
    ctx.moveTo(-w / 2, -l / 2);
    ctx.lineTo(w / 2, -l / 2);
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, -l / 2 - 8);
    ctx.moveTo(-4, -l / 2 - 4);
    ctx.lineTo(0, -l / 2 - 8);
    ctx.lineTo(4, -l / 2 - 4);
    ctx.stroke();
    ctx.restore();
  }

  /** Line showing which way the robot faces at a point, with a knob at the end that can be dragged. */
  function drawHeading(i, s, sx, sy, r, color) {
    if (!Number.isFinite(s.end.h)) return;
    const hx = Math.sin(s.end.h * RAD);
    const hy = -Math.cos(s.end.h * RAD);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(sx + hx * r, sy + hy * r);
    ctx.lineTo(sx + hx * (r + 9), sy + hy * (r + 9));
    ctx.stroke();
    if (s.edit && s.edit.theta) {
      const d = r + 11;
      const kx = sx + hx * d;
      const ky = sy + hy * d;
      const big = i === selStep || (drag && drag.step === i);
      ctx.fillStyle = color;
      ctx.strokeStyle = '#111';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(kx, ky, big ? 4 : 2.5, 0, Math.PI * 2);
      ctx.fill();
      if (big) ctx.stroke();
      hits.push({ type: 'knob', step: i, sx: kx, sy: ky, r: 6 });
    }
    ctx.restore();
  }

  function drawPoint(i, s, label) {
    const color = stepColor(s);
    const sel = i === selStep;
    const [sx, sy] = toScreen(s.end.x, s.end.y);
    const r = sel ? 9 : 7;
    if (flash && flash.step === i) {
      const t = (performance.now() - flash.start) / FLASH_MS;
      if (t < 1) {
        const phase = (t * 2) % 1; // two pulses
        ctx.save();
        ctx.strokeStyle = '#ffffff';
        ctx.globalAlpha = (1 - phase) * 0.9;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(sx, sy, r + 3 + phase * 16, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.save();
    if (selStep >= 0 && !sel) ctx.globalAlpha = 0.75;
    drawHeading(i, s, sx, sy, r, color);
    ctx.fillStyle = color;
    ctx.strokeStyle = sel ? '#ffffff' : '#111';
    ctx.lineWidth = sel ? 2 : 1.5;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#111';
    ctx.font = `bold ${label.length > 1 ? 8 : 9}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, sx, sy + 0.5);
    ctx.restore();
    hits.push({ type: 'step', step: i, sx, sy, r: r + 3 });
  }

  function drawStart() {
    drawPoint(0, routine.steps[0], 'S');
  }

  function drawWaypoints() {
    routine.steps.forEach((s, i) => {
      if (s.kind === 'motion' && s.end) drawPoint(i, s, String(i));
    });
  }

  function drawRobotAtTime() {
    if (!routine.totalTime) return;
    const p = poseAtTime(time);
    if (!p) return;
    drawRobot(p, { stroke: '#ffffff', fill: 'rgba(255,255,255,0.16)', lineWidth: 2 });
  }

  function renderSummary() {
    if (!routine) {
      summaryEl.textContent = '';
      return;
    }
    const points = routine.steps.length - 1;
    const total = routine.totalTime / 1000;
    summaryEl.innerHTML =
      `<span>${points} point${points === 1 ? '' : 's'}</span>` +
      `<span class="${total > 15 ? 'over' : ''}" title="Estimated from the speed settings. A match autonomous period is 15 s.">about ${total.toFixed(1)} s</span>`;
  }

  // ------------------------------------------------------------------ time

  function updateTime() {
    const total = routine ? routine.totalTime : 0;
    scrub.max = String(Math.max(10, Math.round(total)));
    scrub.value = String(Math.round(time));
    timeLabel.textContent = `${(time / 1000).toFixed(2)} / ${(total / 1000).toFixed(2)} s`;
    playBtn.textContent = playing ? '❚❚' : '▶';
  }

  function setTime(t) {
    const total = routine ? routine.totalTime : 0;
    time = Math.max(0, Math.min(total, t));
    updateTime();
    draw();
  }

  function tick(ts) {
    if (!playing) return;
    const dt = lastTs ? ts - lastTs : 0;
    lastTs = ts;
    time += dt * speed;
    if (time >= routine.totalTime) {
      time = routine.totalTime;
      playing = false;
    }
    updateTime();
    draw();
    if (playing) requestAnimationFrame(tick);
  }

  function togglePlay() {
    if (!routine || !routine.totalTime) return;
    playing = !playing;
    if (playing) {
      if (time >= routine.totalTime) time = 0;
      lastTs = 0;
      requestAnimationFrame(tick);
    }
    updateTime();
  }

  // ------------------------------------------------------------------ selection

  function revealStep(i) {
    const s = routine && routine.steps[i];
    if (!s) return;
    vscode.postMessage({ type: 'reveal', startLine: s.blockStart, endLine: s.blockEnd, focusLine: s.line, focusEndLine: s.endLine });
  }

  function selectStep(i, opts) {
    selStep = i;
    const s = routine && routine.steps[i];
    if (s && !playing) setTime(s.endTime); // show the robot at that point
    else draw();
    if (opts && opts.reveal) revealStep(i);
  }

  function flashLoop() {
    if (!flash) {
      flashRunning = false;
      return;
    }
    draw();
    if (performance.now() - flash.start < FLASH_MS) requestAnimationFrame(flashLoop);
    else {
      flash = null;
      flashRunning = false;
      draw();
    }
  }

  /** The editor cursor landed on this step's code: select it, bring it into view, pulse it, show its popup. */
  function focusStep(i) {
    const s = routine && routine.steps[i];
    if (!s || !s.end) return;
    selectStep(i);
    // pan if the point is outside the zoomed-in view
    let [sx, sy] = toScreen(s.end.x, s.end.y);
    const m = 30;
    if (sx < m || sy < m || sx > size - m || sy > size - m) {
      setView(s.end.x, s.end.y, half);
      [sx, sy] = toScreen(s.end.x, s.end.y);
    }
    // scroll the view back up to the field if it was scrolled away
    if (wrap.scrollIntoView) wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    flash = { step: i, start: performance.now() };
    if (!flashRunning) {
      flashRunning = true;
      requestAnimationFrame(flashLoop);
    }
    draw();
    showTooltip(stepTooltip(i), sx, sy);
    tipPinned = true;
  }

  // ------------------------------------------------------------------ hit testing / tooltip

  function hitsAt(mx, my) {
    const found = [];
    for (const h of hits) {
      const d = Math.hypot(h.sx - mx, h.sy - my);
      if (d <= h.r) found.push({ ...h, d });
    }
    found.sort((a, b) => a.d - b.d);
    return found;
  }

  function nearestPath(mx, my) {
    let best = null;
    let bd = 7;
    for (const p of pathPts) {
      const d = Math.hypot(p.sx - mx, p.sy - my);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  // ---- hover popups: where it goes, which way it faces, how fast, when

  const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

  function topSpeed(s) {
    const cut = s.endTime - s.startTime;
    let v = 0;
    for (const p of s.samples || []) if (p[4] <= cut + 1) v = Math.max(v, p[3]);
    return v;
  }

  function stepTitle(i) {
    const s = routine.steps[i];
    if (s.kind === 'start') return 'Start';
    return isTurn(s) ? `Turn ${i}` : `Point ${i}`;
  }

  function stepTooltip(i) {
    const s = routine.steps[i];
    const lines = [`<b>${stepTitle(i)}</b>${s.label && s.kind !== 'start' ? ` <i>${esc(s.label)}</i>` : ''}`];
    const e = s.end || {};
    if (s.kind === 'start') {
      lines.push(`(${fmt(e.x)}, ${fmt(e.y)}), facing ${fmtA(e.h)}`);
    } else if (isTurn(s)) {
      lines.push(`Turns to face ${fmtA(e.h)}`);
      lines.push(`<span class="dim">done at ${secs(s.endTime)}</span>`);
    } else if (s.type === 'invalid') {
      lines.push('<span class="dim">This step could not be plotted</span>');
    } else {
      lines.push(`Drives ${s.forwards === false ? 'backwards ' : ''}to (${fmt(e.x)}, ${fmt(e.y)}), facing ${fmtA(e.h)}`);
      lines.push(`<span class="dim">top speed ${Math.round(topSpeed(s))} in/s · arrives at ${secs(s.endTime)}</span>`);
    }
    return lines.join('<br>');
  }

  function showTooltip(html, mx, my) {
    tooltip.innerHTML = html;
    tooltip.style.display = 'block';
    const tw = tooltip.offsetWidth;
    const th = tooltip.offsetHeight;
    let x = mx + 14;
    let y = my + 14;
    if (x + tw > size) x = Math.max(0, mx - tw - 10);
    if (y + th > size) y = Math.max(0, my - th - 10);
    tooltip.style.left = `${x}px`;
    tooltip.style.top = `${y}px`;
  }

  function hideTooltip() {
    tipPinned = false;
    tooltip.style.display = 'none';
  }

  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    lastMouse = { mx, my };
    const [fx, fy] = toField(mx, my);
    coordsEl.textContent = `x ${fx.toFixed(1)}  y ${fy.toFixed(1)}`;
    coordsEl.style.display = 'block';
    if (!routine || (drag && (drag.moved || drag.blocked))) return;
    const found = hitsAt(mx, my);
    if (found.length) {
      const grab = grabAt(mx, my);
      canvas.style.cursor = grab ? (grab.mode === 'rotate' ? 'grab' : 'move') : 'pointer';
      const parts = [];
      const seenSteps = new Set();
      for (const h of found) {
        if (h.type === 'knob' && !seenSteps.has(h.step)) {
          seenSteps.add(h.step);
          const s = routine.steps[h.step];
          parts.push(`<b>${stepTitle(h.step)}</b><br>Facing ${fmtA(s.end.h)}<br><span class="dim">drag to rotate</span>`);
        }
        if (h.type === 'step' && !seenSteps.has(h.step)) {
          seenSteps.add(h.step);
          parts.push(stepTooltip(h.step) + (grab && grab.step === h.step && grab.mode === 'move' ? '<br><span class="dim">drag to move</span>' : ''));
        }
      }
      showTooltip(parts.slice(0, 3).join('<hr>'), mx, my);
      return;
    }
    const p = nearestPath(mx, my);
    if (p) {
      canvas.style.cursor = 'pointer';
      const s = routine.steps[p.step];
      const smp = p.sample;
      showTooltip(
        `<b>${stepTitle(p.step)}</b>${s.label ? ` <i>${esc(s.label)}</i>` : ''}<br>` +
          `(${fmt(smp[0])}, ${fmt(smp[1])}), facing ${fmtA(smp[2])}<br>` +
          `<span class="dim">${Math.round(smp[3])} in/s · ${secs(s.startTime + smp[4])}</span>`,
        mx,
        my,
      );
      return;
    }
    canvas.style.cursor = 'crosshair';
    hideTooltip();
  });

  canvas.addEventListener('mouseleave', () => {
    hideTooltip();
    coordsEl.style.display = 'none';
    lastMouse = null;
  });

  // ------------------------------------------------------------------ zoom

  /** Zoom by `factor` (<1 zooms in) keeping the field point under (mx, my) fixed; default: view centre. */
  function zoomBy(factor, mx, my) {
    if (mx === undefined) {
      mx = size / 2;
      my = size / 2;
    }
    const [fx, fy] = toField(mx, my);
    const nh = Math.max(8, Math.min(VIEW, half * factor));
    const nk = size / (2 * nh);
    setView(fx - (mx / nk - nh), fy - (nh - my / nk), nh);
    hideTooltip();
    draw();
  }

  function resetZoom() {
    setView(0, 0, VIEW);
    fitMode = false;
    vscode.setState({ ...(vscode.getState() || {}), fit: fitMode });
    draw();
  }

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      // trackpads send many small deltas, mouse wheels a few large ones
      const steps = Math.max(-4, Math.min(4, e.deltaY / (e.deltaMode === 1 ? 3 : 100)));
      zoomBy(Math.pow(1.15, steps), e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false },
  );
  canvas.addEventListener('dblclick', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (hitsAt(e.clientX - rect.left, e.clientY - rect.top).length) return;
    resetZoom();
  });
  $('zoomIn').addEventListener('click', () => zoomBy(1 / 1.4));
  $('zoomOut').addEventListener('click', () => zoomBy(1.4));
  $('zoomBtn').addEventListener('click', () => {
    if (half < VIEW - 0.01) return resetZoom();
    fitView();
    fitMode = true;
    vscode.setState({ ...(vscode.getState() || {}), fit: fitMode });
    draw();
  });

  // ------------------------------------------------------------------ drag: pan the view, or move points (edits the code)

  let suppressClick = false;
  let previewSeq = 0;
  let previewBusy = false;
  let previewPending = null;
  let awaitingApply = false;

  const isLiteral = (ref) => !!ref && ref.literal;
  const snap = (v, q) => Math.round(v / q) * q;

  /** What a press at (mx, my) would drag: a heading knob, a look-at target, a waypoint, or nothing. */
  function grabAt(mx, my) {
    for (const h of hitsAt(mx, my)) {
      const s = routine.steps[h.step];
      if (!s || !s.edit) continue;
      if (h.type === 'knob' && s.edit.theta) return { mode: 'rotate', step: h.step, keys: ['theta'] };
      if (h.type === 'step' && s.edit.x && s.edit.y && (s.kind === 'start' || s.type === 'pose' || s.type === 'point')) {
        return { mode: 'move', step: h.step, keys: ['x', 'y'] };
      }
    }
    return null;
  }

  function blockedReason(s, keys, force) {
    if (force) return null;
    const bad = keys.filter((key) => !isLiteral(s.edit[key]));
    if (!bad.length) return null;
    const what = bad.map((key) => (key === 'theta' ? 'direction' : key)).join(' and ');
    return `its ${what} ${bad.length > 1 ? 'are' : 'is'} worked out in the code (${bad.map((key) => s.edit[key].text).join(', ')}), not a plain number. Hold Ctrl while dragging to replace it with a number.`;
  }

  /** Shows the dragged values on the local copy of the routine right away (the re-simulated path follows). */
  function applyOverride(r, d) {
    const s = r && r.steps[d.step];
    if (!s || !d.values) return;
    const v = d.values;
    if (d.mode === 'rotate') {
      s.end = { ...s.end, h: ((v.theta % 360) + 360) % 360 };
      if (s.target) s.target = { ...s.target, theta: s.end.h };
    } else if (d.target) {
      s.target = { ...s.target, x: v.x, y: v.y };
    } else {
      s.end = { ...s.end, x: v.x, y: v.y };
      s.target = { ...s.target, x: v.x, y: v.y };
    }
  }

  function sendPreview() {
    if (!drag || drag.mode === 'pan' || !drag.values) return;
    if (previewBusy) {
      previewPending = true;
      return;
    }
    previewBusy = true;
    previewPending = false;
    vscode.postMessage({ type: 'dragPreview', seq: ++previewSeq, step: drag.step, values: drag.values });
  }

  function dragLabel(d) {
    const v = d.values;
    if (d.mode === 'rotate') return `<b>facing ${fmtA(v.theta)}</b>`;
    return `<b>x ${fmt(v.x)} · y ${fmt(v.y)}</b>`;
  }

  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const grab = routine && !e.shiftKey && !e.altKey && !awaitingApply ? grabAt(mx, my) : null;
    if (grab) {
      const s = routine.steps[grab.step];
      const [px, py] = toField(mx, my);
      const base = grab.target ? s.target : s.end;
      drag = { ...grab, x: e.clientX, y: e.clientY, moved: false, dx: base.x - px, dy: base.y - py, orig: null, values: null };
      return;
    }
    drag = { mode: 'pan', x: e.clientX, y: e.clientY, cx: viewCx, cy: viewCy, moved: false };
  });

  window.addEventListener('mousemove', (e) => {
    if (!drag) return;
    const dxp = e.clientX - drag.x;
    const dyp = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dxp) + Math.abs(dyp) < 4) return;

    if (drag.mode === 'pan') {
      if (half >= VIEW - 0.01) return; // nothing to pan at full-field view
      drag.moved = true;
      setView(drag.cx - dxp / k, drag.cy + dyp / k, half);
      canvas.style.cursor = 'grabbing';
      hideTooltip();
      draw();
      return;
    }

    const s = routine && routine.steps[drag.step];
    if (!s) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const force = e.ctrlKey || e.metaKey;
    if (!drag.moved) {
      const why = blockedReason(s, drag.keys, force);
      if (why) {
        drag.blocked = why;
        showTooltip(`<span class="warn">⚠ Can't drag ${stepTitle(drag.step)}: ${esc(why)}</span>`, mx, my);
        return;
      }
      drag.moved = true;
      drag.blocked = null;
      drag.force = force;
      drag.orig = routine;
      routine = JSON.parse(JSON.stringify(routine)); // local copy that the drag modifies
      selStep = drag.step;
      playing = false;
      revealStep(drag.step);
    }
    if (drag.blocked) return;
    drag.force = drag.force || force;

    if (drag.mode === 'rotate') {
      const [sx, sy] = toScreen(s.end.x, s.end.y);
      let th = Math.atan2(mx - sx, -(my - sy)) / RAD;
      th = snap(th, e.shiftKey ? 15 : 1);
      th = ((th % 360) + 360) % 360;
      // keep the sign style of the original number, e.g. -90 stays negative
      const o = drag.orig.steps[drag.step].edit.theta;
      const origVal = o ? Number(String(o.text).replace(/[fF]$/, '')) : NaN;
      if (Number.isFinite(origVal) && origVal < 0 && th > 180) th -= 360;
      drag.values = { theta: th };
    } else {
      const [px, py] = toField(mx, my);
      const q = e.shiftKey ? 1 : 0.5;
      const clamp = (v) => Math.max(-72, Math.min(72, v));
      drag.values = { x: clamp(snap(px + drag.dx, q)), y: clamp(snap(py + drag.dy, q)) };
    }
    applyOverride(routine, drag);
    canvas.style.cursor = drag.mode === 'rotate' ? 'grabbing' : 'move';
    draw();
    showTooltip(dragLabel(drag) + `<br><span class="dim">${stepTitle(drag.step)} · let go to save${drag.mode === 'rotate' ? ' · Shift: 15° steps' : ' · Shift: whole inches'}</span>`, mx, my);
    sendPreview();
  });

  window.addEventListener('mouseup', () => {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.moved || d.blocked) {
      // swallow the click that follows this mouseup, but not a later one (the drag may end off the field)
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
    }
    if (d.mode === 'pan' || !d.moved || !d.values) return;
    // Did anything change compared with the code?
    const s0 = d.orig.steps[d.step];
    const before = d.mode === 'rotate' ? { theta: s0.end.h } : d.target ? { x: s0.target.x, y: s0.target.y } : { x: s0.end.x, y: s0.end.y };
    const same = Object.keys(d.values).every((key) =>
      key === 'theta' ? Math.abs(((d.values.theta - before.theta) % 360 + 540) % 360 - 180) < 1e-6 : Math.abs(d.values[key] - before[key]) < 1e-6,
    );
    hideTooltip();
    if (same) {
      routine = d.orig;
      draw();
      return;
    }
    awaitingApply = true;
    vscode.postMessage({ type: 'applyDrag', step: d.step, values: d.values, force: !!d.force });
  });

  canvas.addEventListener('click', (e) => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    if (e.shiftKey || e.altKey) {
      const [fx, fy] = toField(mx, my);
      const r = (v) => Math.round(v * 2) / 2;
      vscode.postMessage({ type: 'copy', text: `${r(fx)}, ${r(fy)}` });
      return;
    }
    if (!routine) return;
    const found = hitsAt(mx, my);
    if (found.length) {
      // Clicking the same spot again cycles through overlapping points.
      const options = [];
      for (const h of found) if (!options.includes(h.step)) options.push(h.step);
      const cur = options.indexOf(selStep);
      selectStep(options[cur >= 0 ? (cur + 1) % options.length : 0], { reveal: true });
      return;
    }
    const p = nearestPath(mx, my);
    if (p) {
      selStep = p.step;
      revealStep(p.step);
      setTime(routine.steps[p.step].startTime + p.sample[4]);
      return;
    }
    selStep = -1;
    draw();
  });

  // ------------------------------------------------------------------ controls

  playBtn.addEventListener('click', togglePlay);
  scrub.addEventListener('input', () => {
    playing = false;
    setTime(Number(scrub.value));
  });
  speedSel.addEventListener('change', () => {
    speed = Number(speedSel.value) || 1;
    vscode.setState({ ...(vscode.getState() || {}), speed });
  });
  fieldSel.addEventListener('change', () => vscode.postMessage({ type: 'setField', value: fieldSel.value }));
  if (keyEl) {
    if (saved.keyOpen === false) keyEl.open = false;
    keyEl.addEventListener('toggle', () => {
      vscode.setState({ ...(vscode.getState() || {}), keyOpen: keyEl.open });
      resize();
    });
  }
  routineSelect.addEventListener('change', () => vscode.postMessage({ type: 'selectRoutine', name: routineSelect.value }));
  const openBtn = $('openPanel');
  if (openBtn) openBtn.addEventListener('click', () => vscode.postMessage({ type: 'openPanel' }));

  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') && e.key !== ' ') return;
    if (e.key === '+' || e.key === '=') return zoomBy(1 / 1.4);
    if (e.key === '-' || e.key === '_') return zoomBy(1.4);
    if (e.key === '0') return resetZoom();
    if (!routine) return;
    if (e.key === ' ') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'j') {
      e.preventDefault();
      selectStep(Math.min(routine.steps.length - 1, selStep + 1), { reveal: true });
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'k') {
      e.preventDefault();
      selectStep(Math.max(0, selStep - 1), { reveal: true });
    } else if (e.key === 'Escape') {
      selStep = -1;
      hideTooltip();
      draw();
    }
  });

  new ResizeObserver(() => resize()).observe(wrap);
  window.addEventListener('resize', resize);

  // ------------------------------------------------------------------ messages from extension

  function applyState(msg) {
    const prevName = routine ? routine.name : null;
    model = msg;
    routine = msg.routine || null;
    awaitingApply = false;
    if (drag && drag.mode !== 'pan' && drag.moved) {
      // The file changed mid-drag: keep dragging on top of the new version.
      if (routine && routine.name === prevName && routine.steps[drag.step]) {
        drag.orig = routine;
        routine = JSON.parse(JSON.stringify(routine));
        applyOverride(routine, drag);
      } else drag = null;
    }

    routineSelect.innerHTML = (msg.routines || []).map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('');
    if (msg.selected) routineSelect.value = msg.selected;

    const img = msg.config && msg.config.fieldImage;
    if (img !== fieldImgSrc) {
      fieldImgSrc = img;
      fieldImg = null;
      if (img) {
        if (!imgCache.has(img)) {
          const im = new Image();
          im.onload = () => draw();
          im.src = img;
          imgCache.set(img, im);
        }
        fieldImg = imgCache.get(img);
      }
    }
    const cfg = msg.config || {};
    fieldSel.value = cfg.fieldMode || 'auto';
    fieldSel.options[0].textContent = `Auto (${cfg.field === 'skills' ? 'Skills' : 'Match'})`;
    fieldSel.hidden = !!(cfg.fieldImage && !cfg.fieldImageMargin); // a custom image is set

    if (!routine) {
      mainEl.hidden = !(msg.routines && msg.routines.length);
      emptyEl.hidden = !mainEl.hidden;
      emptyEl.innerHTML = msg.fileName
        ? `<p><b>${esc(msg.fileName)}</b> has no LemLib routines.</p><p>Any function that calls <code>chassis.moveToPose</code>, <code>moveToPoint</code>, <code>turnToHeading</code>, <code>swingToHeading</code> … or <code>setPose</code> shows up here.</p>`
        : '<p>Open your autonomous <code>.cpp</code> file (e.g. <code>src/auton.cpp</code>) to plot its routines.</p><p>Every function that calls <code>chassis.moveToPose</code>, <code>moveToPoint</code>, <code>turnToHeading</code> … shows up in the dropdown.</p>';
      renderSummary();
      updateTime();
      draw();
      return;
    }
    mainEl.hidden = false;
    emptyEl.hidden = true;

    if (routine.name !== prevName) {
      selStep = -1;
      lastFocus = -1;
      flash = null;
      hideTooltip();
      time = 0;
      playing = false;
      if (fitMode) fitView();
      else setView(0, 0, VIEW);
    } else {
      if (selStep >= routine.steps.length) selStep = -1;
      time = Math.min(time, routine.totalTime);
    }
    renderSummary();
    updateTime();
    resize();
    draw();
    if (lastMouse) canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: lastMouse.mx + canvas.getBoundingClientRect().left, clientY: lastMouse.my + canvas.getBoundingClientRect().top }));
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'state') applyState(msg);
    else if (msg.type === 'preview') {
      previewBusy = false;
      // Live re-simulated path while dragging.
      if (msg.routine && routine && drag && drag.moved && drag.step === msg.step && msg.routine.name === routine.name) {
        routine = msg.routine;
        if (drag) applyOverride(routine, drag);
        if (time > routine.totalTime) time = routine.totalTime;
        renderSummary();
        updateTime();
        draw();
      }
      if (previewPending && drag) sendPreview();
    } else if (msg.type === 'cursor' && routine) {
      if (msg.step < 0) return;
      if (msg.focus) {
        // cursor on the motion itself (e.g. a moveToPose line)
        if (msg.step !== lastFocus || msg.mouse) focusStep(msg.step);
        lastFocus = msg.step;
        return;
      }
      lastFocus = -1;
      if (tipPinned) {
        hideTooltip();
        tipPinned = false;
      }
      if (msg.step !== selStep) selectStep(msg.step);
    }
  });

  resize();
  vscode.postMessage({ type: 'ready' });
})();

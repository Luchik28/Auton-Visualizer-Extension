'use strict';
/**
 * Turns a parsed routine into something drawable:
 *   - one "step" per motion command, with a simulated path (x, y, heading, speed, time),
 *   - "events" for everything in between (motors, pistons, delays, waits),
 *   - an estimated timeline that follows LemLib 0.5 semantics:
 *       * motions are async by default (the call returns immediately),
 *       * starting a motion while another is running blocks until the running one finishes,
 *       * waitUntilDone() / waitUntil(x) / pros::delay(ms) advance the clock.
 *
 * Coordinates use LemLib's convention: inches, field centre is (0, 0),
 * heading θ in degrees, 0 = +Y, 90 = +X (clockwise).
 *
 * The physics is a rough kinematic model (speed limit, acceleration, steering toward the
 * boomerang "carrot" point). Paths look like what LemLib does; times are estimates.
 */

const { evaluate, splitArgs, MOTION_METHODS } = require('./parser');

const DT = 0.01; // s
const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
const MAX_SIM_TIME = 15; // s per motion

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const norm360 = (a) => ((a % 360) + 360) % 360;
const wrap180 = (a) => norm360(a + 180) - 180;
const dirVec = (h) => ({ x: Math.sin(h * RAD), y: Math.cos(h * RAD) });
const bearing = (from, to) => norm360(Math.atan2(to.x - from.x, to.y - from.y) * DEG);
const r2 = (v) => Math.round(v * 100) / 100;

const DEFAULT_CONFIG = {
  maxVelocity: 70, // in/s at maxSpeed 127
  acceleration: 150, // in/s^2
  maxAngularVelocity: 400, // deg/s at maxSpeed 127
  angularAcceleration: 2000, // deg/s^2
  defaultLead: 0.6,
  trackWidth: 12,
  turnGain: 6, // 1/s, steering responsiveness while driving
};

// ---------------------------------------------------------------------------------------------
// Motion models

function simDrive(start, tgt, o, cfg) {
  const vMax = (cfg.maxVelocity * clamp(o.maxSpeed, 0, 127)) / 127;
  const vMin = Math.min(vMax, (cfg.maxVelocity * clamp(o.minSpeed, 0, 127)) / 127);
  const wMax = Math.max(20, (cfg.maxAngularVelocity * clamp(o.maxSpeed, 0, 127)) / 127);
  const acc = cfg.acceleration;
  const fwd = o.forwards;
  let x = start.x;
  let y = start.y;
  let travel = fwd ? start.h : norm360(start.h + 180);
  let v = o.v0 || 0;
  let t = 0;
  let dist = 0;
  const samples = [{ x, y, h: start.h, v, t, p: 0 }];
  const exitR = Math.max(0.5, o.earlyExitRange || 0);
  const finalTravel = o.theta == null ? null : fwd ? o.theta : norm360(o.theta + 180);
  let best = Infinity;
  let stall = 0;
  let close = false;

  while (t < MAX_SIM_TIME) {
    const d = Math.hypot(tgt.x - x, tgt.y - y);
    if (d <= exitR) break;
    if (d < best - 1e-4) {
      best = d;
      stall = 0;
    } else if (d < 8) {
      stall += DT;
      if (stall > 0.3) break;
    }
    if (d < 7.5) close = true; // LemLib switches to "settling" behaviour inside 7.5 in

    let w;
    let vt;
    if (!close) {
      // Boomerang carrot point: target pulled back along the final heading by lead * distance.
      let ax = tgt.x;
      let ay = tgt.y;
      if (finalTravel != null && o.lead > 0) {
        const u = dirVec(finalTravel);
        ax -= u.x * o.lead * d;
        ay -= u.y * o.lead * d;
      }
      const err = wrap180(Math.atan2(ax - x, ay - y) * DEG - travel);
      w = clamp(cfg.turnGain * err, -wMax, wMax);
      vt = Math.min(vMax, Math.sqrt(2 * acc * d));
      if (vMin > 0) vt = Math.max(vt, vMin);
      vt *= Math.max(0, Math.cos(err * RAD)); // LemLib scales lateral output by cos(angular error)
    } else {
      // Settling: drive the distance projected onto the current heading; moveToPose also turns
      // toward the final heading, moveToPoint stops steering. Exit once the target is passed.
      const proj = d * Math.cos(wrap180(Math.atan2(tgt.x - x, tgt.y - y) * DEG - travel) * RAD);
      if (proj <= 0.05) break;
      w = finalTravel != null ? clamp(cfg.turnGain * wrap180(finalTravel - travel), -wMax, wMax) : 0;
      vt = Math.min(vMax, Math.sqrt(2 * acc * proj));
      if (vMin > 0) vt = Math.max(vt, vMin);
    }
    v = vt > v ? Math.min(vt, v + acc * DT) : vt;
    travel = norm360(travel + w * DT);
    x += Math.sin(travel * RAD) * v * DT;
    y += Math.cos(travel * RAD) * v * DT;
    dist += v * DT;
    t += DT;
    samples.push({ x, y, h: fwd ? travel : norm360(travel + 180), v, t, p: dist });
  }

  let endH = fwd ? travel : norm360(travel + 180);
  if (o.theta != null) {
    t += Math.abs(wrap180(o.theta - endH)) / wMax; // small settle turn
    endH = norm360(o.theta);
  }
  dist += Math.hypot(tgt.x - x, tgt.y - y);
  const endV = o.minSpeed > 0 ? v : 0;
  samples.push({ x: tgt.x, y: tgt.y, h: endH, v: endV, t, p: dist });
  return { samples, duration: t * 1000, endPose: { x: tgt.x, y: tgt.y, h: endH }, endV, unit: 'in' };
}

/** Turn in place, or swing around one locked side (o.side = 'left' | 'right'). */
function simTurn(start, targetH, o, cfg) {
  let delta = wrap180(targetH - start.h);
  if (o.direction === 'cw' && delta < 0) delta += 360;
  if (o.direction === 'ccw' && delta > 0) delta -= 360;
  const sign = delta < 0 ? -1 : 1;
  const total = Math.abs(delta);
  const swing = o.side === 'left' || o.side === 'right';
  const scale = swing ? 0.5 : 1; // a swing only drives one side
  const wMax = Math.max(10, ((cfg.maxAngularVelocity * clamp(o.maxSpeed, 0, 127)) / 127) * scale);
  const wMin = Math.min(wMax, ((cfg.maxAngularVelocity * clamp(o.minSpeed, 0, 127)) / 127) * scale);
  const alpha = cfg.angularAcceleration * scale;
  const exitDeg = Math.max(0.5, o.earlyExitRange || 0);
  const r = cfg.trackWidth / 2;

  let pivot = null;
  if (o.side === 'left') {
    const u = dirVec(start.h - 90);
    pivot = { x: start.x + u.x * r, y: start.y + u.y * r };
  } else if (o.side === 'right') {
    const u = dirVec(start.h + 90);
    pivot = { x: start.x + u.x * r, y: start.y + u.y * r };
  }
  const poseFor = (turned) => {
    const h = norm360(start.h + sign * turned);
    if (!pivot) return { x: start.x, y: start.y, h };
    const u = dirVec(o.side === 'left' ? h + 90 : h - 90);
    return { x: pivot.x + u.x * r, y: pivot.y + u.y * r, h };
  };

  let turned = 0;
  let w = 0;
  let t = 0;
  const samples = [{ ...poseFor(0), v: 0, t: 0, p: 0 }];
  while (total - turned > exitDeg && t < MAX_SIM_TIME) {
    const rem = total - turned;
    let wt = Math.min(wMax, Math.sqrt(2 * alpha * rem));
    if (wMin > 0) wt = Math.max(wt, wMin);
    w = wt > w ? Math.min(wt, w + alpha * DT) : wt;
    turned = Math.min(total, turned + w * DT);
    t += DT;
    samples.push({ ...poseFor(turned), v: pivot ? w * RAD * r : 0, t, p: turned });
  }
  const end = poseFor(total);
  samples.push({ ...end, v: 0, t, p: total });
  return { samples, duration: t * 1000, endPose: end, endV: 0, unit: 'deg' };
}

function sampleAt(samples, tSec) {
  if (tSec <= samples[0].t) return samples[0];
  const last = samples[samples.length - 1];
  if (tSec >= last.t) return last;
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= tSec) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const f = b.t > a.t ? (tSec - a.t) / (b.t - a.t) : 0;
  return {
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
    h: norm360(a.h + wrap180(b.h - a.h) * f),
    v: a.v + (b.v - a.v) * f,
    t: tSec,
    p: a.p + (b.p - a.p) * f,
  };
}

function packSamples(samples) {
  const out = [];
  const stride = 3;
  for (let i = 0; i < samples.length; i += stride) {
    const s = samples[i];
    out.push([r2(s.x), r2(s.y), r2(s.h), r2(s.v), Math.round(s.t * 1000)]);
  }
  const s = samples[samples.length - 1];
  const lastOut = out[out.length - 1];
  if (!lastOut || lastOut[4] !== Math.round(s.t * 1000) || lastOut[0] !== r2(s.x) || lastOut[1] !== r2(s.y)) {
    out.push([r2(s.x), r2(s.y), r2(s.h), r2(s.v), Math.round(s.t * 1000)]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Argument helpers

function parseParams(txt) {
  const out = {};
  if (!txt) return out;
  const b = txt.indexOf('{');
  const e = txt.lastIndexOf('}');
  if (b < 0 || e < b) return out;
  for (const part of splitArgs(txt.slice(b + 1, e))) {
    const m = /^\.?\s*([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/.exec(part);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const isFalse = (txt) => /^(?:false|0)$/.test(String(txt).trim());
const isTrue = (txt) => /^(?:true|1)$/.test(String(txt).trim());
const isParamsArg = (txt) => typeof txt === 'string' && /\{[\s\S]*\}\s*$/.test(txt);

function parseDirection(txt) {
  if (!txt) return 'auto';
  if (/CCW|COUNTER/i.test(txt)) return 'ccw';
  if (/CW|CLOCKWISE/i.test(txt)) return 'cw';
  return 'auto';
}

function parseSide(txt) {
  if (!txt) return null;
  if (/LEFT/i.test(txt)) return 'left';
  if (/RIGHT/i.test(txt)) return 'right';
  return null;
}

const DELAY_METHODS = new Set(['delay', 'wait', 'sleep', 'task_delay', 'wait_for']);

// ---------------------------------------------------------------------------------------------
// Routine builder

// A plain number literal (what a dragged point may overwrite): 24, -48.5, .5, 1e2, 3.0f
const NUMBER_LITERAL = /^[-+]?\s*(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[fF]?$/;

/** Where argument `i` of `call` sits in the source, so the editor can rewrite it. */
function argRef(call, i) {
  if (i == null || !call.argRanges || !call.argRanges[i]) return null;
  const [start, end] = call.argRanges[i];
  const text = call.args[i];
  return { index: i, start, end, text, literal: NUMBER_LITERAL.test(text) };
}

// Argument positions of x / y / theta for each motion (for drag-to-edit).
const EDIT_ARGS = {
  moveToPose: { x: 0, y: 1, theta: 2 },
  moveTo: { x: 0, y: 1, theta: 2 },
  moveToPoint: { x: 0, y: 1 },
  turnToPoint: { x: 0, y: 1 },
  turnTo: { x: 0, y: 1 },
  swingToPoint: { x: 0, y: 1 },
  turnToHeading: { theta: 0 },
  swingToHeading: { theta: 0 },
};

function editRefs(call, map) {
  const out = {};
  for (const k of Object.keys(map)) out[k] = argRef(call, map[k]);
  return out;
}

function buildRoutine(fn, globalConsts, userCfg) {
  const cfg = { ...DEFAULT_CONFIG, ...(userCfg || {}) };
  const scope = new Map(globalConsts || []);
  const lookup = (name) => {
    if (scope.has(name)) return scope.get(name);
    const last = name.split('::').pop();
    return scope.has(last) ? scope.get(last) : undefined;
  };

  const steps = [];
  const events = [];
  const motionSteps = [];
  let pose = { x: 0, y: 0, h: 0 };
  let t = 0;
  let motionEnd = 0;
  let lastMotion = null;
  let poseWasSet = false;

  const start = {
    index: 0,
    kind: 'start',
    type: 'start',
    method: 'start',
    label: 'Start',
    note: null,
    line: fn.line,
    endLine: fn.line,
    blockStart: fn.line,
    blockEnd: fn.endLine,
    from: { ...pose },
    end: { ...pose },
    target: { ...pose },
    startTime: 0,
    endTime: 0,
    warnings: [],
    events: [],
  };
  steps.push(start);
  let current = start;

  const num = (txt, warnings, what) => {
    if (txt === undefined || txt === '') {
      warnings.push(`Missing ${what}`);
      return NaN;
    }
    const r = evaluate(txt, lookup);
    if (!Number.isFinite(r.value)) warnings.push(`Couldn't evaluate ${what} \`${txt}\`${r.error ? ` (${r.error})` : ''}`);
    return r.value;
  };

  const addEvent = (kind, st, extra) => {
    const ev = {
      index: events.length,
      kind,
      text: st.display,
      label: st.label,
      note: st.note,
      line: st.line,
      endLine: st.endLine,
      time: t,
      step: current.index,
      ...extra,
    };
    events.push(ev);
    current.events.push(ev.index);
    return ev;
  };

  for (const st of fn.statements) {
    const call = st.call;
    const method = call && call.method;

    if (st.kind === 'control') {
      addEvent('control', st, {});
      continue;
    }

    if (call && MOTION_METHODS.has(method) && method !== 'follow') {
      const step = handleMotion(st, call);
      if (step) {
        steps.push(step);
        current = step;
      }
      continue;
    }

    if (call && method === 'setPose') {
      const w = [];
      let a = call.args;
      const wrapped = a.length === 1;
      if (wrapped) {
        const inner = /\(([\s\S]*)\)\s*$|\{([\s\S]*)\}\s*$/.exec(a[0]);
        if (inner) a = splitArgs(inner[1] !== undefined ? inner[1] : inner[2]);
      }
      let x = num(a[0], w, 'x');
      let y = num(a[1], w, 'y');
      let h = a[2] !== undefined ? num(a[2], w, 'theta') : 0;
      if (a[3] !== undefined && isTrue(a[3])) h *= DEG;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(h)) {
        pose = { x, y, h: norm360(h) };
        if (!motionSteps.length) {
          start.from = { ...pose };
          start.end = { ...pose };
          start.target = { ...pose };
          start.line = st.line;
          start.label = st.label || 'Start';
          start.stmtIndex = fn.statements.indexOf(st);
          // setPose(x, y, theta[, radians]): editable unless wrapped in a Pose{...} or given in radians
          start.edit = wrapped ? null : editRefs(call, a[3] !== undefined && isTrue(a[3]) ? { x: 0, y: 1 } : { x: 0, y: 1, theta: 2 });
          poseWasSet = true;
        }
      } else {
        current.warnings.push(...w);
      }
      addEvent('setPose', st, { pose: { ...pose } });
      continue;
    }

    if (call && method === 'waitUntilDone') {
      const ev = addEvent('wait', st, {});
      t = Math.max(t, motionEnd);
      ev.until = t;
      continue;
    }

    if (call && method === 'waitUntil') {
      const w = [];
      const target = num(call.args[0], w, 'waitUntil distance');
      const ev = addEvent('wait', st, {});
      let until = motionEnd;
      if (lastMotion && Number.isFinite(target) && lastMotion._samples) {
        const hit = lastMotion._samples.find((s) => s.p >= target);
        if (hit) until = Math.min(motionEnd, lastMotion.startTime + hit.t * 1000);
      }
      t = Math.max(t, until);
      ev.until = t;
      if (w.length) current.warnings.push(...w);
      continue;
    }

    if (call && DELAY_METHODS.has(method) && !/chassis/i.test(call.object)) {
      const w = [];
      let ms = num(call.args[0], w, 'delay');
      if (call.args[1] && /\bsec|seconds\b/.test(call.args[1])) ms *= 1000;
      const ev = addEvent('delay', st, { ms: Number.isFinite(ms) ? ms : 0 });
      if (Number.isFinite(ms) && ms > 0) t += ms;
      ev.until = t;
      if (w.length) current.warnings.push(...w);
      continue;
    }

    if (call && (method === 'cancelMotion' || method === 'cancelAllMotions')) {
      addEvent('cancel', st, {});
      if (lastMotion && motionEnd > t) {
        lastMotion.endTime = t;
        lastMotion.rest = sampleAt(lastMotion._samples, (t - lastMotion.startTime) / 1000);
        lastMotion.warnings.push(`Cancelled at ${(t / 1000).toFixed(2)} s`);
        motionEnd = t;
        pose = { x: lastMotion.rest.x, y: lastMotion.rest.y, h: lastMotion.rest.h };
      }
      continue;
    }

    if (st.assign) {
      const r = evaluate(st.assign.expr, lookup);
      if (Number.isFinite(r.value)) {
        const prev = lookup(st.assign.name);
        let v = r.value;
        if (st.assign.op !== '=' && prev !== undefined) {
          if (st.assign.op === '+=') v = prev + v;
          else if (st.assign.op === '-=') v = prev - v;
          else if (st.assign.op === '*=') v = prev * v;
          else if (st.assign.op === '/=') v = prev / v;
        }
        scope.set(st.assign.name, v);
      }
      addEvent('code', st, {});
      continue;
    }

    const ev = addEvent('action', st, {});
    if (call && method === 'follow') ev.warning = 'Pure-pursuit path files are not plotted';
  }

  function handleMotion(st, call) {
    const a = call.args;
    const m = call.method;
    const w = [];
    let type;
    let xT;
    let yT;
    let thT;
    let timeoutT;
    let paramsT;
    let asyncT;
    let sideT;
    let legacy = null;

    switch (m) {
      case 'moveToPose':
        type = 'pose'; [xT, yT, thT, timeoutT, paramsT, asyncT] = a; break;
      case 'moveToPoint':
        type = 'point'; [xT, yT, timeoutT, paramsT, asyncT] = a; break;
      case 'turnToHeading':
        type = 'turnHeading'; [thT, timeoutT, paramsT, asyncT] = a; break;
      case 'turnToPoint':
        type = 'turnPoint'; [xT, yT, timeoutT, paramsT, asyncT] = a; break;
      case 'swingToHeading':
        type = 'swingHeading'; [thT, sideT, timeoutT, paramsT, asyncT] = a; break;
      case 'swingToPoint':
        type = 'swingPoint'; [xT, yT, sideT, timeoutT, paramsT, asyncT] = a; break;
      case 'moveTo': // LemLib 0.4: moveTo(x, y, theta, timeout, async=false, forwards=true, chasePower, lead, maxSpeed)
        type = 'pose'; [xT, yT, thT, timeoutT] = a;
        if (isParamsArg(a[4])) { paramsT = a[4]; asyncT = a[5]; }
        else legacy = { async: a[4] !== undefined ? isTrue(a[4]) : false, forwards: a[5], lead: a[7], maxSpeed: a[8] };
        break;
      case 'turnTo': // LemLib 0.4: turnTo(x, y, timeout, async=false, reversed=false, maxSpeed)
        type = 'turnPoint'; [xT, yT, timeoutT] = a;
        if (isParamsArg(a[3])) { paramsT = a[3]; asyncT = a[4]; }
        else legacy = { async: a[3] !== undefined ? isTrue(a[3]) : false, reversed: a[4], maxSpeed: a[5] };
        break;
      default:
        return null;
    }
    if (paramsT !== undefined && !isParamsArg(paramsT) && asyncT === undefined) {
      asyncT = paramsT; // e.g. moveToPoint(x, y, 1000, false) is unusual, but be lenient
      paramsT = undefined;
    }

    const p = parseParams(paramsT);
    const opt = (key, def) => (p[key] !== undefined ? num(p[key], w, key) : def);
    let forwards = p.forwards !== undefined ? !isFalse(p.forwards) : true;
    let maxSpeed = opt('maxSpeed', 127);
    const minSpeed = opt('minSpeed', 0);
    const earlyExitRange = opt('earlyExitRange', 0);
    let lead = opt('lead', cfg.defaultLead);
    const direction = parseDirection(p.direction);
    let blocking = asyncT !== undefined && isFalse(asyncT);
    if (legacy) {
      blocking = !legacy.async;
      if (legacy.forwards !== undefined) forwards = !isFalse(legacy.forwards);
      if (legacy.reversed !== undefined) forwards = !isTrue(legacy.reversed);
      if (legacy.lead !== undefined) lead = num(legacy.lead, w, 'lead');
      if (legacy.maxSpeed !== undefined) maxSpeed = num(legacy.maxSpeed, w, 'maxSpeed');
    }

    const needsXY = type !== 'turnHeading' && type !== 'swingHeading';
    const needsTheta = type === 'pose' || type === 'turnHeading' || type === 'swingHeading';
    const x = needsXY ? num(xT, w, 'x') : pose.x;
    const y = needsXY ? num(yT, w, 'y') : pose.y;
    let theta = null;
    if (needsTheta) {
      const v = num(thT, w, 'theta');
      theta = Number.isFinite(v) ? norm360(v) : NaN;
    }
    const timeout = timeoutT !== undefined ? num(timeoutT, w, 'timeout') : Infinity;
    const side = parseSide(sideT);
    if ((type === 'swingHeading' || type === 'swingPoint') && !side) w.push(`Couldn't tell which side is locked from \`${sideT}\``);

    const step = {
      index: steps.length,
      kind: 'motion',
      type,
      method: m,
      label: st.label,
      note: st.note,
      line: st.line,
      endLine: st.endLine,
      labelLine: st.labelLine,
      text: st.display,
      stmtIndex: fn.statements.indexOf(st),
      edit: editRefs(call, EDIT_ARGS[m] || {}),
      from: { ...pose },
      target: { x, y, theta },
      end: null,
      forwards,
      side,
      opts: { maxSpeed, minSpeed, earlyExitRange, lead: type === 'pose' ? lead : undefined, direction },
      timeout,
      blocking,
      queued: false,
      startTime: 0,
      endTime: 0,
      simDuration: 0,
      timedOut: false,
      samples: [],
      warnings: w,
      events: [],
    };

    if (!Number.isFinite(x) || !Number.isFinite(y) || (needsTheta && !Number.isFinite(theta))) {
      step.type = 'invalid';
      step.end = { ...pose };
      step.startTime = step.endTime = t;
      w.unshift('Target could not be evaluated, so this step is skipped in the plot');
      return step;
    }
    if (!poseWasSet && !motionSteps.length) start.warnings.push('No chassis.setPose(...) before the first motion, so the plot starts at (0, 0, 0°)');

    // Timeline: a new motion waits for the running one to finish.
    const startTime = Math.max(t, motionEnd);
    step.queued = motionEnd > t + 0.5;
    t = startTime;

    let v0 = 0;
    if (lastMotion && lastMotion.endV > 0 && startTime - lastMotion.endTime < 25 && lastMotion.forwards === forwards) v0 = lastMotion.endV;

    let sim;
    const o = { forwards, maxSpeed, minSpeed, earlyExitRange, lead, direction, v0 };
    switch (type) {
      case 'pose':
        if (Math.hypot(x - pose.x, y - pose.y) < 1) sim = simTurn(pose, theta, { ...o, earlyExitRange: 0 }, cfg);
        else sim = simDrive(pose, { x, y }, { ...o, theta }, cfg);
        sim.endPose = { x, y, h: theta };
        break;
      case 'point':
        sim = simDrive(pose, { x, y }, { ...o, theta: null, lead: 0 }, cfg);
        break;
      case 'turnHeading':
        sim = simTurn(pose, theta, o, cfg);
        break;
      case 'turnPoint': {
        const hd = norm360(bearing(pose, { x, y }) + (forwards ? 0 : 180));
        sim = simTurn(pose, hd, o, cfg);
        step.target.theta = hd;
        break;
      }
      case 'swingHeading':
        sim = simTurn(pose, theta, { ...o, side }, cfg);
        break;
      case 'swingPoint': {
        const hd = norm360(bearing(pose, { x, y }) + (forwards ? 0 : 180));
        sim = simTurn(pose, hd, { ...o, side }, cfg);
        step.target.theta = hd;
        break;
      }
      default:
        return null;
    }

    const cut = Number.isFinite(timeout) && timeout > 0 ? Math.min(sim.duration, timeout) : sim.duration;
    step.simDuration = sim.duration;
    step.timedOut = sim.duration > cut + 1;
    if (step.timedOut) {
      w.push(`Estimated ${(sim.duration / 1000).toFixed(2)} s needed but timeout is ${(timeout / 1000).toFixed(2)} s, so the robot may stop short`);
    }
    if (Math.abs(x) > 72 || Math.abs(y) > 72) w.push('Target is outside the field (±72 in)');

    step.startTime = startTime;
    step.endTime = startTime + cut;
    step.end = { x: r2(sim.endPose.x), y: r2(sim.endPose.y), h: r2(sim.endPose.h) };
    step.endV = sim.endV;
    step.unit = sim.unit;
    step._samples = sim.samples;
    step.rest = step.timedOut ? sampleAt(sim.samples, cut / 1000) : { ...sim.endPose };
    step.samples = packSamples(sim.samples);

    motionEnd = step.endTime;
    if (blocking) t = motionEnd;
    pose = { ...sim.endPose };
    lastMotion = step;
    motionSteps.push(step);
    return step;
  }

  // ------------------------------------------------------------------ timeline + event poses
  const totalTime = Math.max(t, motionEnd);

  function poseAt(time) {
    let rest = start.end;
    for (const s of motionSteps) {
      if (time < s.startTime) break;
      if (time <= s.endTime) {
        const p = sampleAt(s._samples, (time - s.startTime) / 1000);
        return { x: p.x, y: p.y, h: p.h, v: p.v, step: s.index };
      }
      rest = s.rest;
    }
    return { x: rest.x, y: rest.y, h: rest.h, v: 0, step: -1 };
  }

  const timeline = [];
  const STEP_MS = 20;
  for (let tm = 0; tm <= totalTime + STEP_MS; tm += STEP_MS) {
    const time = Math.min(tm, totalTime);
    const p = poseAt(time);
    timeline.push([Math.round(time), r2(p.x), r2(p.y), r2(p.h), p.step]);
    if (time >= totalTime) break;
  }

  for (const ev of events) {
    const p = poseAt(ev.time);
    ev.pose = { x: r2(p.x), y: r2(p.y), h: r2(p.h) };
    ev.moving = p.step >= 0;
  }

  // Code block for each step: from its label comment / call line until the next step begins.
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const next = steps[i + 1];
    s.blockStart = i === 0 ? fn.line : s.labelLine != null ? s.labelLine : s.line;
    const nextStart = next ? (next.labelLine != null ? next.labelLine : next.line) : fn.endLine + 1;
    s.blockEnd = Math.max(s.blockStart, nextStart - 1);
    delete s._samples;
    delete s.labelLine;
  }

  return {
    name: fn.name,
    line: fn.line,
    endLine: fn.endLine,
    steps,
    events,
    timeline,
    totalTime,
    config: { maxVelocity: cfg.maxVelocity },
  };
}

module.exports = { buildRoutine, DEFAULT_CONFIG, EDIT_ARGS, NUMBER_LITERAL, _internal: { simDrive, simTurn, sampleAt } };

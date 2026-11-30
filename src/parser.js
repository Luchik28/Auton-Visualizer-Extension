'use strict';
/**
 * A deliberately small C++ scanner for LemLib autonomous files.
 *
 * It is not a real C++ parser. It:
 *   1. masks comments / strings / preprocessor lines (keeping character offsets intact),
 *   2. finds top-level function definitions,
 *   3. splits each function body into a flat, in-order list of statements,
 *   4. recognises call statements like `chassis.moveToPose(1, 2, 90, 1000, {...})`.
 *
 * Control flow (if / for / while) is flattened: every statement is visited once, in source order.
 */

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'else', 'do', 'case', 'new',
  'delete', 'throw', 'decltype', 'alignof', 'static_assert', 'operator',
]);

const MOTION_METHODS = new Set([
  'moveToPose', 'moveToPoint', 'turnToHeading', 'turnToPoint', 'swingToHeading', 'swingToPoint',
  'moveTo', 'turnTo', 'follow',
]);

// ---------------------------------------------------------------------------------------------
// Masking

function maskSource(src) {
  const n = src.length;
  const out = new Array(n);
  const comments = [];
  const directives = [];
  const blank = (a, b) => {
    for (let k = a; k < b && k < n; k++) out[k] = src[k] === '\n' ? '\n' : ' ';
  };
  let lineStart = true;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {
      let j = i;
      while (j < n && src[j] !== '\n') j++;
      comments.push({ start: i, end: j, text: src.slice(i + 2, j).replace(/^\/+/, '').trim() });
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && nx === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      const body = src.slice(i + 2, Math.max(i + 2, j - 2));
      comments.push({ start: i, end: j, text: body.replace(/^\s*\*+ ?/gm, '').replace(/\s+/g, ' ').trim() });
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      out[i] = ch;
      let j = i + 1;
      while (j < n && src[j] !== ch && src[j] !== '\n') {
        if (src[j] === '\\') j++;
        j++;
      }
      blank(i + 1, j);
      if (j < n && src[j] === ch) out[j] = ch;
      i = j + 1;
      lineStart = false;
      continue;
    }
    if (ch === '#' && lineStart) {
      let j = i;
      while (j < n) {
        if (src[j] === '\n') {
          let b = j - 1;
          if (src[b] === '\r') b--;
          if (src[b] !== '\\') break;
        }
        j++;
      }
      directives.push({ start: i, end: j, text: src.slice(i, j) });
      blank(i, j);
      i = j;
      continue;
    }
    out[i] = ch;
    if (ch === '\n') lineStart = true;
    else if (ch !== ' ' && ch !== '\t' && ch !== '\r') lineStart = false;
    i++;
  }
  return { clean: out.join(''), comments, directives };
}

// ---------------------------------------------------------------------------------------------
// Helpers

const PAIRS = { '(': ')', '{': '}', '[': ']' };

function findMatching(text, open) {
  const o = text[open];
  const c = PAIRS[o];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === o) depth++;
    else if (ch === c) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split a comma-separated argument list (top level only). Returns [{text, start, end}] with
 *  `start`/`end` the offsets of the trimmed text inside `str`. */
function splitArgRanges(str) {
  const out = [];
  let depth = 0;
  let start = 0;
  const push = (a, b) => {
    const raw = str.slice(a, b);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    out.push({ text, start: a + lead, end: a + lead + text.length });
  };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      push(start, i);
      start = i + 1;
    }
  }
  if (str.slice(start).trim() || out.length) push(start, str.length);
  return out;
}

function splitArgs(str) {
  return splitArgRanges(str).map((a) => a.text);
}

function buildLineIndex(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function displayText(raw) {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------
// Expression evaluation (numbers, + - * / %, parentheses, constants, a few math functions)

const BUILTINS = {
  M_PI: Math.PI, PI: Math.PI, M_PI_2: Math.PI / 2, M_PI_4: Math.PI / 4, M_E: Math.E,
  true: 1, false: 0, INFINITY: Infinity,
};

const FUNCS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, atan: Math.atan, atan2: Math.atan2,
  asin: Math.asin, acos: Math.acos, sqrt: Math.sqrt, fabs: Math.abs, abs: Math.abs,
  pow: Math.pow, hypot: Math.hypot, fmin: Math.min, fmax: Math.max, min: Math.min, max: Math.max,
  round: Math.round, floor: Math.floor, ceil: Math.ceil,
  degToRad: (d) => (d * Math.PI) / 180, radToDeg: (r) => (r * 180) / Math.PI,
  deg_to_rad: (d) => (d * Math.PI) / 180, rad_to_deg: (r) => (r * 180) / Math.PI,
};

const CAST_TYPES = new Set(['double', 'float', 'int', 'long', 'short', 'unsigned', 'int32_t', 'uint32_t', 'int16_t', 'uint8_t', 'size_t']);

function tokenize(s) {
  const toks = [];
  const re = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[fFlLuU]*|([A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)|(\S))/y;
  let m;
  while (re.lastIndex < s.length && (m = re.exec(s))) {
    if (m[1] !== undefined) toks.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] !== undefined) toks.push({ t: 'id', v: m[2].replace(/\s+/g, '') });
    else if (m[3] !== undefined) toks.push({ t: 'op', v: m[3] });
  }
  return toks;
}

/** @returns {{value:number, error?:string}} */
function evaluate(expr, lookup) {
  const toks = tokenize(String(expr));
  let i = 0;
  const isOp = (v) => toks[i] && toks[i].t === 'op' && toks[i].v === v;
  const expect = (v) => {
    if (!isOp(v)) throw new Error(`expected '${v}'`);
    i++;
  };
  const resolve = (name) => {
    const last = name.split('::').pop();
    let v = lookup ? lookup(name) : undefined;
    if (v === undefined && BUILTINS[name] !== undefined) v = BUILTINS[name];
    if (v === undefined && BUILTINS[last] !== undefined) v = BUILTINS[last];
    if (v === undefined) throw new Error(`unknown name '${name}'`);
    return v;
  };
  function expr0() {
    let v = term();
    while (isOp('+') || isOp('-')) {
      const op = toks[i++].v;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  function term() {
    let v = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = toks[i++].v;
      const r = unary();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  function unary() {
    if (isOp('-')) { i++; return -unary(); }
    if (isOp('+')) { i++; return unary(); }
    return primary();
  }
  function primary() {
    const tk = toks[i++];
    if (!tk) throw new Error('unexpected end');
    if (tk.t === 'num') return tk.v;
    if (tk.t === 'op' && tk.v === '(') {
      if (toks[i] && toks[i].t === 'id' && CAST_TYPES.has(toks[i].v) && toks[i + 1] && toks[i + 1].v === ')') {
        i += 2;
        return unary();
      }
      const v = expr0();
      expect(')');
      return v;
    }
    if (tk.t === 'id') {
      if (isOp('(')) {
        i++;
        const args = [];
        if (!isOp(')')) {
          args.push(expr0());
          while (isOp(',')) { i++; args.push(expr0()); }
        }
        expect(')');
        const f = FUNCS[tk.v.split('::').pop()];
        if (!f) throw new Error(`unknown function '${tk.v}'`);
        return f(...args);
      }
      return resolve(tk.v);
    }
    throw new Error(`unexpected '${tk.v}'`);
  }
  try {
    if (!toks.length) throw new Error('empty');
    const v = expr0();
    if (i < toks.length) throw new Error(`unexpected '${toks[i].v}'`);
    return { value: v };
  } catch (e) {
    return { value: NaN, error: e.message };
  }
}

// ---------------------------------------------------------------------------------------------
// Constants (#define NAME value, const / constexpr NAME = value)

function collectConstants(clean, directives) {
  const consts = new Map();
  const lookup = (name) => (consts.has(name) ? consts.get(name) : consts.get(name.split('::').pop()));
  for (const d of directives) {
    const text = d.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\\\r?\n/g, ' ').trim();
    const m = /^#\s*define\s+([A-Za-z_]\w*)\s+(.+)$/.exec(text);
    if (!m) continue;
    const v = evaluate(m[2], lookup);
    if (Number.isFinite(v.value)) consts.set(m[1], v.value);
  }
  const re = /\b(?:constexpr|const)\b[^;{}()=]*?\b([A-Za-z_]\w*)\s*=\s*([^;{}]+);/g;
  let m;
  while ((m = re.exec(clean))) {
    const v = evaluate(m[2], lookup);
    if (Number.isFinite(v.value) && !consts.has(m[1])) consts.set(m[1], v.value);
  }
  return consts;
}

// ---------------------------------------------------------------------------------------------
// Functions

function parseHeader(header, offset) {
  if (/=\s*$/.test(header)) return null;
  const p = header.indexOf('(');
  if (p < 0) return null;
  const before = header.slice(0, p);
  const m = /(~?[A-Za-z_]\w*(?:\s*::\s*~?[A-Za-z_]\w*)*)\s*$/.exec(before);
  if (!m) return null;
  const name = m[1].replace(/\s+/g, '');
  if (KEYWORDS.has(name.split('::').pop())) return null;
  if (/^\s*(?:enum|union)\b/.test(header)) return null;
  const close = findMatching(header, p);
  return {
    name,
    nameOffset: offset + m.index,
    params: close > 0 ? header.slice(p + 1, close).replace(/\s+/g, ' ').trim() : '',
  };
}

function findFunctions(clean) {
  const fns = [];
  const n = clean.length;
  let segStart = 0;
  let i = 0;
  while (i < n) {
    const ch = clean[i];
    if (ch === ';' || ch === '}') {
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === '(') {
      const m = findMatching(clean, i);
      i = m < 0 ? n : m + 1;
      continue;
    }
    if (ch === '{') {
      const header = clean.slice(segStart, i);
      if (/^\s*(?:namespace\b|extern\s*"|(?:class|struct)\b)/.test(header) && !/[=)]\s*$/.test(header)) {
        // A scope we look inside of (namespace / class body).
        segStart = i + 1;
        i++;
        continue;
      }
      const end = findMatching(clean, i);
      if (end < 0) break;
      const fn = parseHeader(header, segStart);
      if (fn) {
        fn.openBrace = i;
        fn.bodyStart = i + 1;
        fn.bodyEnd = end;
        fns.push(fn);
      }
      i = end + 1;
      segStart = i;
      continue;
    }
    i++;
  }
  return fns;
}

// ---------------------------------------------------------------------------------------------
// Statements

function isBlockHeader(head) {
  const h = head.trim();
  if (!h) return true;
  if (/^(?:else|do|try)$/.test(h)) return true;
  if (/^(?:else\s+)?(?:if|for|while|switch|catch)\b/.test(h)) return true;
  if (/(?:^|[^:]):$/.test(h)) return true; // case X: { / default: {
  return false;
}

function splitStatements(clean, start, end) {
  const out = [];
  let s = null;
  let i = start;
  while (i < end) {
    const ch = clean[i];
    if (s === null) {
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
      if (ch === '}' || ch === ';') { i++; continue; }
      s = i;
    }
    if (ch === '(' || ch === '[') {
      const m = findMatching(clean, i);
      i = m < 0 || m >= end ? end : m + 1;
      continue;
    }
    if (ch === ';') {
      out.push({ start: s, end: i + 1, kind: 'stmt' });
      s = null;
      i++;
      continue;
    }
    if (ch === '{') {
      const head = clean.slice(s, i);
      if (isBlockHeader(head)) {
        if (head.trim()) out.push({ start: s, end: i, kind: 'control' });
        s = null;
        i++;
        continue;
      }
      const m = findMatching(clean, i); // initializer / lambda body: part of the statement
      i = m < 0 || m >= end ? end : m + 1;
      continue;
    }
    if (ch === '}') {
      if (s !== null && clean.slice(s, i).trim()) out.push({ start: s, end: i, kind: 'stmt' });
      s = null;
      i++;
      continue;
    }
    i++;
  }
  if (s !== null && clean.slice(s, end).trim()) out.push({ start: s, end, kind: 'stmt' });
  return out;
}

function stripControl(text) {
  let t = text;
  let control = false;
  for (let guard = 0; guard < 12; guard++) {
    t = t.trimStart();
    let m;
    if ((m = /^(?:else\s+)?(?:if|while|for|switch)\s*\(/.exec(t))) {
      const close = findMatching(t, m[0].length - 1);
      if (close < 0) break;
      t = t.slice(close + 1);
      control = true;
      continue;
    }
    if ((m = /^(?:else|do)\b/.exec(t))) {
      t = t.slice(m[0].length);
      control = true;
      continue;
    }
    if ((m = /^(?:case\b[^:]*|default\s*):(?!:)/.exec(t))) {
      t = t.slice(m[0].length);
      control = true;
      continue;
    }
    break;
  }
  return { inner: t.trim(), control };
}

const CALL_RE = /^((?:[A-Za-z_]\w*\s*(?:::|\.|->)\s*)*)([A-Za-z_]\w*)\s*\(/;

/** `base` is the source offset of `text`; when given, `argRanges` holds each argument's
 *  [start, end) offset in the source (used to rewrite numbers when a point is dragged). */
function parseCall(text, base) {
  const m = CALL_RE.exec(text);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = findMatching(text, open);
  if (close < 0) return null;
  const tail = text.slice(close + 1).replace(/;\s*$/, '').trim();
  if (tail) return null;
  const object = m[1].replace(/\s+/g, '').replace(/(?:::|\.|->)$/, '');
  const ranges = splitArgRanges(text.slice(open + 1, close));
  const call = { object, method: m[2], args: ranges.map((r) => r.text) };
  if (base != null) call.argRanges = ranges.map((r) => [base + open + 1 + r.start, base + open + 1 + r.end]);
  return call;
}

const DECL_RE = /^(?:(?:const|constexpr|static|volatile)\s+)*(?:double|float|int|long|short|unsigned|auto|size_t|u?int\d+_t)(?:\s+(?:int|long|double))*\s+([A-Za-z_]\w*)\s*=\s*([\s\S]+?);?$/;
const ASSIGN_RE = /^([A-Za-z_]\w*)\s*([+\-*/]?=)(?!=)\s*([\s\S]+?);?$/;

function parseAssignment(text) {
  let m = DECL_RE.exec(text);
  if (m) return { name: m[1], op: '=', expr: m[2] };
  m = ASSIGN_RE.exec(text);
  if (m) return { name: m[1], op: m[2], expr: m[3] };
  return null;
}

// ---------------------------------------------------------------------------------------------
// File

function parseFile(src) {
  const { clean, comments, directives } = maskSource(src);
  const starts = buildLineIndex(src);
  const consts = collectConstants(clean, directives);
  const functions = [];

  for (const fn of findFunctions(clean)) {
    const raw = splitStatements(clean, fn.bodyStart, fn.bodyEnd);
    const statements = raw.map((r) => {
      const rawText = clean.slice(r.start, r.end);
      const cleanText = rawText.trim();
      const { inner, control } = stripControl(cleanText);
      const isHeaderOnly = r.kind === 'control';
      const st = {
        start: r.start,
        end: r.end,
        line: lineOf(starts, r.start),
        endLine: lineOf(starts, Math.max(r.start, r.end - 1)),
        kind: isHeaderOnly ? 'control' : 'stmt',
        control: control || isHeaderOnly,
        display: displayText(src.slice(r.start, r.end)),
        label: null,
        labelLine: null,
        note: null,
        call: null,
        assign: null,
      };
      if (!isHeaderOnly && inner) {
        // `inner` is a suffix of `cleanText`, so its source offset follows from the lengths.
        const innerStart = r.start + (rawText.length - rawText.trimStart().length) + (cleanText.length - inner.length);
        st.call = parseCall(inner, innerStart);
        if (!st.call) st.assign = parseAssignment(inner);
      }
      return st;
    });

    // Attach comments: the comment(s) right above a statement become its label;
    // a comment on the same line after a statement becomes that statement's note.
    let ci = 0;
    while (ci < comments.length && comments[ci].end <= fn.bodyStart) ci++;
    let prevEnd = fn.bodyStart;
    let prev = null;
    for (const st of statements) {
      const labels = [];
      while (ci < comments.length && comments[ci].start < st.start) {
        const c = comments[ci++];
        if (c.start < prevEnd) continue;
        if (prev && lineOf(starts, c.start) === prev.endLine) prev.note = c.text;
        else if (c.text) labels.push(c);
      }
      if (labels.length) {
        st.label = labels[labels.length - 1].text;
        st.labelLine = lineOf(starts, labels[0].start);
      }
      prevEnd = st.end;
      prev = st;
    }
    while (ci < comments.length && comments[ci].start < fn.bodyEnd) {
      const c = comments[ci++];
      if (prev && c.start >= prev.end && lineOf(starts, c.start) === prev.endLine) prev.note = c.text;
    }

    functions.push({
      name: fn.name,
      params: fn.params,
      line: lineOf(starts, fn.nameOffset),
      bodyStartLine: lineOf(starts, fn.openBrace),
      endLine: lineOf(starts, fn.bodyEnd),
      statements,
      isRoutine: statements.some((s) => s.call && (MOTION_METHODS.has(s.call.method) || s.call.method === 'setPose')),
    });
  }

  return { functions, consts };
}

module.exports = {
  parseFile,
  evaluate,
  splitArgs,
  splitArgRanges,
  findMatching,
  MOTION_METHODS,
  // exported for tests
  _internal: { maskSource, findFunctions, splitStatements, stripControl, parseCall, collectConstants },
};

'use strict';
const vscode = require('vscode');
const path = require('path');
const { parseFile } = require('./src/parser');
const { buildRoutine } = require('./src/simulator');

const VIEW_ID = 'autonVisualizer.view';
// The bundled field images are 500 px wide and include the walls: the playing field runs from px 9 to 491.
const FIELD_MARGIN = (9 * 144) / 482;
const BUNDLED_FIELDS = { match: 'field.png', skills: 'field-skills.png' };
const CPP_LANGS = new Set(['cpp', 'c', 'cuda-cpp', 'objective-cpp']);
const CPP_EXT = /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;

function isCpp(doc) {
  return !!doc && doc.uri.scheme !== 'output' && (CPP_LANGS.has(doc.languageId) || CPP_EXT.test(doc.fileName));
}

function readConfig() {
  const c = vscode.workspace.getConfiguration('autonVisualizer');
  return {
    maxVelocity: c.get('maxVelocity', 70),
    acceleration: c.get('acceleration', 150),
    maxAngularVelocity: c.get('maxAngularVelocity', 400),
    angularAcceleration: c.get('angularAcceleration', 2000),
    defaultLead: c.get('defaultLead', 0.6),
    trackWidth: c.get('trackWidth', 12),
    robotWidth: c.get('robotWidth', 15),
    robotLength: c.get('robotLength', 15),
    fieldImage: c.get('fieldImage', ''),
    field: c.get('field', 'auto'),
    codeLens: c.get('codeLens', true),
  };
}

/** Format a dragged value like the literal it replaces (keeps a sign style for angles and an `f` suffix). */
function formatNumber(value, original) {
  let v = Math.round(value * 100) / 100;
  if (Object.is(v, -0)) v = 0;
  let text = String(v);
  if (original && /[fF]$/.test(original.trim())) text += text.includes('.') ? 'f' : '.0f';
  return text;
}

// The key (legend) under the field. Icons match what main.js draws.
const dot = (color, text) =>
  `<svg viewBox="0 0 24 16"><circle cx="12" cy="8" r="6.5" fill="${color}" stroke="#111" stroke-width="1.3"/><text x="12" y="11" font-size="8" font-weight="700" text-anchor="middle" fill="#111" font-family="sans-serif">${text}</text></svg>`;
const KEY_ITEMS = [
  ['<span class="grad"></span>', 'Speed: blue is slow, yellow is fast'],
  ['<svg viewBox="0 0 24 16"><line x1="2" y1="8" x2="22" y2="8" stroke="#ff5fa2" stroke-width="3" stroke-linecap="round"/></svg>', 'Driving forwards'],
  ['<svg viewBox="0 0 24 16"><line x1="2" y1="8" x2="22" y2="8" stroke="#ff5fa2" stroke-width="3" stroke-dasharray="5 3"/></svg>', 'Driving backwards'],
  [dot('#ffffff', 'S'), 'Where the robot starts'],
  [dot('#4fc3f7', '1'), 'A point the robot drives to'],
  [dot('#ce93d8', '2'), 'A turn in place'],
  ['<svg viewBox="0 0 24 16"><circle cx="7" cy="8" r="5" fill="#4fc3f7" stroke="#111" stroke-width="1.2"/><line x1="12" y1="8" x2="19" y2="8" stroke="#4fc3f7" stroke-width="2.5"/><circle cx="20.5" cy="8" r="2.5" fill="#4fc3f7"/></svg>', 'Way the robot faces'],
  ['<svg viewBox="0 0 24 16"><rect x="5" y="2" width="14" height="12" fill="rgba(255,255,255,0.16)" stroke="#fff" stroke-width="1.5"/><line x1="5" y1="2" x2="19" y2="2" stroke="#fff" stroke-width="3"/></svg>', 'The robot (press ▶ to watch it drive)'],
];
const KEY_HTML = `<details id="key" open><summary>Key</summary><div class="key-grid">${KEY_ITEMS.map(
  ([icon, text]) => `<div class="key-item"><span class="key-icon">${icon}</span><span>${text}</span></div>`,
).join('')}</div><div class="key-hint">Drag a point or its knob to change it · scroll to zoom</div></details>`;

function nonce() {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

class AutonVisualizer {
  constructor(context) {
    this.context = context;
    this.webviews = new Set();
    this.panel = null;
    this.uri = null;
    this.parsed = null;
    this.routines = [];
    this.selected = null;
    this.cache = new Map();
    this.follow = true;
    this.reparseTimer = null;
    this.decoratedRange = null;

    this.blockDeco = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: 'rgba(255, 183, 77, 0.07)',
    });
    this.focusDeco = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: 'rgba(255, 183, 77, 0.22)',
      overviewRulerColor: 'rgba(255, 183, 77, 0.9)',
      overviewRulerLane: vscode.OverviewRulerLane.Center,
    });
    context.subscriptions.push(this.blockDeco, this.focusDeco);
  }

  // ------------------------------------------------------------------ document tracking

  /** Parse `doc` and make it the visualised file. Returns false if it was skipped. */
  track(doc, cursorLine, force) {
    if (!isCpp(doc)) return false;
    const parsed = parseFile(doc.getText());
    const routines = parsed.functions.filter((f) => f.isRoutine);
    const sameDoc = this.uri && this.uri.toString() === doc.uri.toString();
    // Don't replace a file that has routines with one that has none (e.g. main.cpp).
    if (!force && !routines.length && this.uri && !sameDoc && this.routines.length) return false;

    this.uri = doc.uri;
    this.parsed = parsed;
    this.routines = routines;
    this.cache.clear();

    const atCursor = cursorLine != null ? this.routineAtLine(cursorLine) : null;
    if (atCursor && (this.follow || !sameDoc)) this.selected = atCursor.name;
    else if (!routines.some((r) => r.name === this.selected)) this.selected = routines[0] ? routines[0].name : null;
    return true;
  }

  routineAtLine(line) {
    return this.routines.find((r) => line >= r.line && line <= r.endLine) || null;
  }

  currentRoutine() {
    if (!this.selected || !this.parsed) return null;
    if (this.cache.has(this.selected)) return this.cache.get(this.selected);
    const fn = this.routines.find((r) => r.name === this.selected);
    if (!fn) return null;
    let routine;
    try {
      routine = buildRoutine(fn, this.parsed.consts, readConfig());
    } catch (err) {
      console.error('[auton-visualizer]', err);
      routine = null;
      vscode.window.setStatusBarMessage(`Auton Visualizer: failed to simulate ${fn.name}: ${err.message}`, 5000);
    }
    this.cache.set(this.selected, routine);
    return routine;
  }

  async findAutonFile() {
    if (this.uri) return;
    const editor = vscode.window.activeTextEditor;
    if (editor && isCpp(editor.document) && this.track(editor.document, editor.selection.active.line)) return;
    try {
      const files = await vscode.workspace.findFiles('**/{auton,autons,autonomous,routes,routines}*.{cpp,cc,cxx}', '**/{node_modules,bin,.d}/**', 10);
      for (const uri of files) {
        const doc = await vscode.workspace.openTextDocument(uri);
        if (this.track(doc) && this.routines.length) return;
      }
    } catch (_) {
      /* no workspace */
    }
  }

  // ------------------------------------------------------------------ webview plumbing

  localRoots() {
    const roots = [vscode.Uri.joinPath(this.context.extensionUri, 'media')];
    for (const f of vscode.workspace.workspaceFolders || []) roots.push(f.uri);
    const img = this.fieldImageUri();
    if (img) roots.push(vscode.Uri.file(path.dirname(img.fsPath)));
    return roots;
  }

  fieldImageUri() {
    const p = (readConfig().fieldImage || '').trim();
    if (!p) return vscode.Uri.joinPath(this.context.extensionUri, 'media', BUNDLED_FIELDS[this.fieldKind()]);
    if (/^none$/i.test(p)) return null;
    if (path.isAbsolute(p)) return vscode.Uri.file(p);
    const folder = (vscode.workspace.workspaceFolders || [])[0];
    return folder ? vscode.Uri.joinPath(folder.uri, p) : null;
  }

  /** 'match' or 'skills'. "auto" picks skills when the routine's name contains "skill". */
  fieldKind() {
    const mode = readConfig().field;
    if (mode === 'match' || mode === 'skills') return mode;
    return /skill/i.test(this.selected || '') ? 'skills' : 'match';
  }

  attach(webview, isPanel) {
    webview.options = { enableScripts: true, localResourceRoots: this.localRoots() };
    webview.html = this.html(webview, isPanel);
    this.webviews.add(webview);
    return webview.onDidReceiveMessage((msg) => this.onMessage(msg, webview));
  }

  html(webview, isPanel) {
    const media = (f) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', f));
    const n = nonce();
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: https:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${media('main.css')}" rel="stylesheet">
<title>Auton Visualizer</title>
</head>
<body class="${isPanel ? 'panel' : 'sidebar'}">
<div id="main">
  <div id="left">
    <div id="toolbar">
      <select id="routineSelect" title="Routine"></select>
      ${isPanel ? '' : '<button class="icon" id="openPanel" title="Open larger view in an editor tab">⤢</button>'}
    </div>
    <div id="fieldWrap">
      <canvas id="field" title=""></canvas>
      <select id="fieldSel" class="overlay" title="Field shown under the paths">
        <option value="auto">Auto</option><option value="match">Match</option><option value="skills">Skills</option>
      </select>
      <div id="zoomCtl">
        <button id="zoomOut" class="overlay" title="Zoom out (−)">−</button>
        <button id="zoomIn" class="overlay" title="Zoom in (+)">+</button>
        <button id="zoomBtn" class="overlay">⊡ Fit</button>
      </div>
      <div id="tooltip"></div>
      <div id="coords"></div>
    </div>
    <div id="playback">
      <button class="icon" id="play" title="Play / pause (Space)">▶</button>
      <input type="range" id="scrub" min="0" max="1000" step="10" value="0">
      <span id="timeLabel">0.00 s</span>
      <select id="speed" title="Playback speed">
        <option value="0.25">¼×</option><option value="0.5">½×</option><option value="1" selected>1×</option><option value="2">2×</option>
      </select>
    </div>
    ${KEY_HTML}
    <div id="summary"></div>
  </div>
</div>
<div id="empty" hidden></div>
<script nonce="${n}" src="${media('main.js')}"></script>
</body>
</html>`;
  }

  stateMessage(webview) {
    const cfg = readConfig();
    const img = this.fieldImageUri();
    return {
      type: 'state',
      fileName: this.uri ? path.basename(this.uri.fsPath) : null,
      routines: this.routines.map((r) => ({ name: r.name, line: r.line })),
      selected: this.selected,
      routine: this.currentRoutine(),
      follow: this.follow,
      config: {
        robotWidth: cfg.robotWidth,
        robotLength: cfg.robotLength,
        maxVelocity: cfg.maxVelocity,
        fieldImage: img ? webview.asWebviewUri(img).toString() : null,
        // inches of wall around the ±72 in field included in the image
        fieldImageMargin: (cfg.fieldImage || '').trim() ? 0 : FIELD_MARGIN,
        fieldMode: cfg.field,
        field: this.fieldKind(),
      },
    };
  }

  postState() {
    for (const w of this.webviews) w.postMessage(this.stateMessage(w));
  }

  /**
   * Tell the field which step the editor cursor is in. When the cursor is on a motion itself
   * (e.g. a moveToPose line), that statement is highlighted in the editor and the field focuses
   * the point: it flashes, scrolls into view and shows its popup.
   */
  postCursor(line, editor, mouse) {
    const r = this.currentRoutine();
    if (!r || line < r.line || line > r.endLine) return;
    let step = r.steps.findIndex((s) => line >= s.blockStart && line <= s.blockEnd);
    const ev = r.events.find((e) => line >= e.line && line <= e.endLine && e.kind !== 'control');
    if (ev) step = ev.step;
    const s = r.steps[step];
    const onMotion = !ev && !!s && s.line != null && line >= s.line && line <= s.endLine && (s.kind === 'motion' || s.line !== r.line);
    if (onMotion && editor) {
      const doc = editor.document;
      const end = Math.min(s.endLine, doc.lineCount - 1);
      editor.setDecorations(this.blockDeco, []);
      editor.setDecorations(this.focusDeco, [new vscode.Range(s.line, 0, end, doc.lineAt(end).text.length)]);
      this.decoratedRange = { uri: doc.uri.toString(), start: s.line, end };
    }
    for (const w of this.webviews) w.postMessage({ type: 'cursor', step, event: ev ? ev.index : -1, focus: onMotion, mouse: !!mouse });
  }

  async onMessage(msg, webview) {
    switch (msg.type) {
      case 'ready':
        await this.findAutonFile();
        webview.postMessage(this.stateMessage(webview));
        break;
      case 'selectRoutine': {
        this.selected = msg.name;
        this.postState();
        const fn = this.routines.find((r) => r.name === msg.name);
        if (fn) this.reveal({ startLine: fn.line, endLine: fn.line, focusLine: fn.line, noDecorate: true });
        break;
      }
      case 'reveal':
        this.reveal(msg);
        break;
      case 'setFollow':
        this.follow = !!msg.value;
        this.context.workspaceState.update('autonVisualizer.follow', this.follow);
        break;
      case 'openPanel':
        vscode.commands.executeCommand('autonVisualizer.openPanel');
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.setStatusBarMessage(`Copied ${msg.text}`, 2500);
        break;
      case 'dragPreview':
        webview.postMessage({ type: 'preview', seq: msg.seq, step: msg.step, routine: this.previewRoutine(msg.step, msg.values) });
        break;
      case 'applyDrag':
        await this.applyDrag(msg);
        break;
      case 'setField':
        await vscode.workspace.getConfiguration('autonVisualizer').update('field', msg.value, vscode.ConfigurationTarget.Global);
        this.postState();
        break;
      case 'status':
        vscode.window.setStatusBarMessage(`Auton Visualizer: ${msg.text}`, 4000);
        break;
    }
  }

  // ------------------------------------------------------------------ drag-to-edit

  /** The selected routine re-simulated with some of one step's arguments replaced (not written to the file). */
  previewRoutine(stepIdx, values) {
    const r = this.currentRoutine();
    const fn = this.routines.find((f) => f.name === this.selected);
    const step = r && r.steps[stepIdx];
    if (!fn || !step || !step.edit || step.stmtIndex == null || step.stmtIndex < 0) return null;
    const st = fn.statements[step.stmtIndex];
    if (!st || !st.call) return null;
    const args = st.call.args.slice();
    for (const [key, value] of Object.entries(values || {})) {
      const ref = step.edit[key];
      if (ref && Number.isFinite(value)) args[ref.index] = formatNumber(value, ref.text);
    }
    const statements = fn.statements.slice();
    statements[step.stmtIndex] = { ...st, call: { ...st.call, args } };
    try {
      return buildRoutine({ ...fn, statements }, this.parsed.consts, readConfig());
    } catch (err) {
      console.error('[auton-visualizer] preview', err);
      return null;
    }
  }

  /** Write dragged values back into the source: replaces the numeric arguments of one call. */
  async applyDrag(msg) {
    const r = this.currentRoutine();
    const step = r && r.steps[msg.step];
    if (!this.uri || !step || !step.edit) return this.postState();
    const doc = await vscode.workspace.openTextDocument(this.uri);
    const edit = new vscode.WorkspaceEdit();
    let changed = 0;
    for (const [key, value] of Object.entries(msg.values || {})) {
      const ref = step.edit[key];
      if (!ref || !Number.isFinite(value)) continue;
      if (!ref.literal && !msg.force) continue;
      const range = new vscode.Range(doc.positionAt(ref.start), doc.positionAt(ref.end));
      if (doc.getText(range) !== ref.text) {
        vscode.window.showWarningMessage('Auton Visualizer: the code changed while dragging, so the edit was not applied. Try again.');
        return this.postState();
      }
      const text = formatNumber(value, ref.text);
      if (text !== ref.text) {
        edit.replace(doc.uri, range, text);
        changed++;
      }
    }
    if (!changed) return this.postState();
    const ok = await vscode.workspace.applyEdit(edit);
    if (!ok) vscode.window.showWarningMessage('Auton Visualizer: could not edit the file.');
    clearTimeout(this.reparseTimer);
    this.track(doc, null, true);
    this.postState();
    if (ok) {
      const s = this.currentRoutine() && this.currentRoutine().steps[msg.step];
      if (s) this.reveal({ startLine: s.blockStart, endLine: s.blockEnd, focusLine: s.line, focusEndLine: s.endLine });
    }
  }

  // ------------------------------------------------------------------ editor highlighting

  async reveal(msg) {
    if (!this.uri) return;
    let editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === this.uri.toString());
    if (!editor) {
      const doc = await vscode.workspace.openTextDocument(this.uri);
      editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: true, preview: false });
    }
    const doc = editor.document;
    const clampLine = (l) => Math.max(0, Math.min(doc.lineCount - 1, l | 0));
    const s = clampLine(msg.startLine);
    const e = clampLine(msg.endLine);
    const f = clampLine(msg.focusLine);
    const fe = clampLine(msg.focusEndLine != null ? msg.focusEndLine : msg.focusLine);

    if (!msg.noDecorate) {
      editor.setDecorations(this.blockDeco, [new vscode.Range(s, 0, e, doc.lineAt(e).text.length)]);
      editor.setDecorations(this.focusDeco, [new vscode.Range(f, 0, fe, doc.lineAt(fe).text.length)]);
      this.decoratedRange = { uri: doc.uri.toString(), start: s, end: e };
    }
    const pos = new vscode.Position(f, doc.lineAt(f).firstNonWhitespaceCharacterIndex);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(Math.min(s, f), 0, Math.max(e, fe), 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  clearDecorations() {
    for (const ed of vscode.window.visibleTextEditors) {
      ed.setDecorations(this.blockDeco, []);
      ed.setDecorations(this.focusDeco, []);
    }
    this.decoratedRange = null;
  }

  // ------------------------------------------------------------------ editor events

  onActiveEditor(editor) {
    if (!editor || !isCpp(editor.document)) return;
    if (this.track(editor.document, editor.selection.active.line)) {
      this.postState();
      this.postCursor(editor.selection.active.line);
    }
  }

  onSelection(e) {
    if (!this.uri || e.textEditor.document.uri.toString() !== this.uri.toString()) return;
    if (e.kind === undefined) return; // our own programmatic selection from reveal()
    const line = e.selections[0].active.line;
    if (this.decoratedRange && (line < this.decoratedRange.start || line > this.decoratedRange.end)) this.clearDecorations();
    const fn = this.routineAtLine(line);
    if (fn && this.follow && fn.name !== this.selected) {
      this.selected = fn.name;
      this.postState();
    }
    // TextEditorSelectionChangeKind.Mouse === 2
    if (this.follow) this.postCursor(line, e.textEditor, e.kind === 2);
  }

  onDocChange(e) {
    if (!this.uri || e.document.uri.toString() !== this.uri.toString() || !e.contentChanges.length) return;
    clearTimeout(this.reparseTimer);
    this.reparseTimer = setTimeout(() => {
      this.track(e.document, null, true);
      this.postState();
    }, 250);
  }

  onConfigChange(e) {
    if (!e.affectsConfiguration('autonVisualizer')) return;
    this.cache.clear();
    if (e.affectsConfiguration('autonVisualizer.fieldImage')) {
      for (const w of this.webviews) w.options = { enableScripts: true, localResourceRoots: this.localRoots() };
    }
    this.postState();
  }
}

// ---------------------------------------------------------------------------------------------

function activate(context) {
  const viz = new AutonVisualizer(context);
  const codeLensEmitter = new vscode.EventEmitter();

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      VIEW_ID,
      {
        resolveWebviewView(view) {
          const sub = viz.attach(view.webview, false);
          view.onDidDispose(() => {
            viz.webviews.delete(view.webview);
            sub.dispose();
          });
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),

    vscode.commands.registerCommand('autonVisualizer.openPanel', () => {
      if (viz.panel) {
        viz.panel.reveal(vscode.ViewColumn.Beside);
        return;
      }
      const panel = vscode.window.createWebviewPanel('autonVisualizer.panel', 'Auton Visualizer', vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: viz.localRoots(),
      });
      panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.svg');
      viz.panel = panel;
      const sub = viz.attach(panel.webview, true);
      panel.onDidDispose(() => {
        viz.webviews.delete(panel.webview);
        viz.panel = null;
        sub.dispose();
      });
    }),

    vscode.commands.registerCommand('autonVisualizer.refresh', () => {
      const ed = vscode.window.activeTextEditor;
      if (ed && isCpp(ed.document)) viz.track(ed.document, ed.selection.active.line, true);
      else if (viz.uri) {
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === viz.uri.toString());
        if (doc) viz.track(doc, null, true);
      }
      viz.cache.clear();
      viz.postState();
    }),

    vscode.commands.registerCommand('autonVisualizer.showRoutine', async (uri, name) => {
      const target = uri ? (typeof uri === 'string' ? vscode.Uri.parse(uri) : uri) : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
      if (!target) return;
      const doc = await vscode.workspace.openTextDocument(target);
      viz.track(doc, null, true);
      if (name) viz.selected = name;
      if (viz.panel) viz.panel.reveal(undefined, true);
      else await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      viz.postState();
    }),

    vscode.languages.registerCodeLensProvider(
      [{ language: 'cpp' }, { language: 'c' }, { pattern: '**/*.{cpp,cc,cxx,hpp,h}' }],
      {
        onDidChangeCodeLenses: codeLensEmitter.event,
        provideCodeLenses(doc) {
          if (!readConfig().codeLens) return [];
          return parseFile(doc.getText())
            .functions.filter((f) => f.isRoutine)
            .map(
              (f) =>
                new vscode.CodeLens(new vscode.Range(f.line, 0, f.line, 0), {
                  title: '▶ Show in Auton Visualizer',
                  command: 'autonVisualizer.showRoutine',
                  arguments: [doc.uri, f.name],
                }),
            );
        },
      },
    ),

    vscode.window.onDidChangeActiveTextEditor((ed) => viz.onActiveEditor(ed)),
    vscode.window.onDidChangeTextEditorSelection((e) => viz.onSelection(e)),
    vscode.workspace.onDidChangeTextDocument((e) => viz.onDocChange(e)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      viz.onConfigChange(e);
      if (e.affectsConfiguration('autonVisualizer.codeLens')) codeLensEmitter.fire();
    }),
    codeLensEmitter,
  );

  if (vscode.window.activeTextEditor) viz.onActiveEditor(vscode.window.activeTextEditor);
}

function deactivate() {}

module.exports = { activate, deactivate, formatNumber };

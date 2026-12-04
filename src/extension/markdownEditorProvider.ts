// The custom text editor: one Session per open editor tab.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  type CheckLinksPayload,
  type CheckLinksResult,
  type CommandId,
  type EditorConfig,
  type HostMessage,
  type ListFilesPayload,
  type ListNotesResult,
  type Mode,
  MODES,
  type NoteHeadingsPayload,
  type ResolveUrisPayload,
  type SaveImagePayload,
  type TextChange,
  VIEW_TYPE,
  type WebviewMessage,
  EXPORT_ACTIONS,
  type ExportAction,
  type RichCopyResult,
} from '../shared/protocol';
import { tokenCss } from '../shared/tokenColors';
import { DocumentSync, type SyncTarget } from './documentSync';
import { listFiles, pickImages, resolveUris, saveImage } from './images';
import { readTocOptions } from './toc';
import { LinkChecker } from './linkCheck';
import { FileWatch } from './fileWatch';
import { NoteIndex, wikiLinksEnabled } from './notes';
import { OutlineMemory } from './outlineMemory';

export interface Stats {
  words: number;
  chars: number;
  selWords: number;
}

type DebugState = Extract<WebviewMessage, { type: 'debugState' }>;

/** What the editor's Export menu needs to know. */
export type ExportState = Pick<EditorConfig, 'canExportPdf' | 'exportPdfHint'>;

/** The name of the colour theme in use, which `[Theme]` sections of the token colour setting refer to. */
function themeName(): string {
  const workbench = vscode.workspace.getConfiguration('workbench');
  if (vscode.workspace.getConfiguration('window').get<boolean>('autoDetectColorScheme')) {
    const kind = vscode.window.activeColorTheme.kind;
    const key =
      kind === vscode.ColorThemeKind.HighContrast
        ? 'preferredHighContrastColorTheme'
        : kind === vscode.ColorThemeKind.HighContrastLight
          ? 'preferredHighContrastLightColorTheme'
          : kind === vscode.ColorThemeKind.Dark
            ? 'preferredDarkColorTheme'
            : 'preferredLightColorTheme';
    const preferred = workbench.get<string>(key);
    if (preferred) return preferred;
  }
  return workbench.get<string>('colorTheme', '');
}

/** Settings outside this extension's own that change how the editor looks. */
const EDITOR_LOOK_SETTINGS = ['editor.tokenColorCustomizations', 'workbench.colorTheme', 'window.autoDetectColorScheme', 'workbench.preferredDarkColorTheme', 'workbench.preferredLightColorTheme', 'workbench.preferredHighContrastColorTheme', 'workbench.preferredHighContrastLightColorTheme'];

function readConfig(resource: vscode.Uri, exporting: ExportState): EditorConfig {
  const c = vscode.workspace.getConfiguration('seamlessMarkdown', resource);
  const mode = c.get<string>('defaultMode', 'half');
  return {
    defaultMode: (MODES as readonly string[]).includes(mode) ? (mode as Mode) : 'half',
    lineWidth: Math.max(0, c.get<number>('lineWidth', 860)),
    fontSize: Math.min(40, Math.max(8, c.get<number>('fontSize', 15))),
    fontFamily: c.get<string>('fontFamily', ''),
    showToolbar: c.get<boolean>('showToolbar', true),
    tableAutoAlign: c.get<boolean>('tableAutoAlign', true),
    pasteRichText: c.get<boolean>('pasteRichText', true),
    customCss: c.get<string>('customCss', ''),
    tokenCss: tokenCss(vscode.workspace.getConfiguration('editor', resource).get('tokenColorCustomizations'), themeName()),
    toc: readTocOptions(resource),
    spellCheck: c.get<boolean>('spellCheck', false),
    checkLinks: c.get<boolean>('checkLinks', true),
    wikiLinks: c.get<boolean>('wikiLinks', false),
    ...exporting,
  };
}

async function confirmNewNote(name: string, location: vscode.Uri): Promise<boolean> {
  const create = 'Create Note';
  const choice = await vscode.window.showInformationMessage(
    `There is no note called "${name}". Create it?`,
    { modal: true, detail: `It will be saved as ${vscode.workspace.asRelativePath(location, false)}.` },
    create,
  );
  return choice === create;
}

export class Session implements SyncTarget {
  readonly sync: DocumentSync;
  mode: Mode;
  stats: Stats = { words: 0, chars: 0, selWords: 0 };
  focused = false;
  ready = false;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly waiters = new Map<number, (value: unknown) => void>();
  private readonly readyWaiters: (() => void)[] = [];
  private nextId = 1;
  private pendingAnchor: string | undefined;
  private pendingLine: number | undefined;

  constructor(
    private readonly provider: MarkdownEditorProvider,
    readonly document: vscode.TextDocument,
    readonly panel: vscode.WebviewPanel,
  ) {
    this.sync = new DocumentSync(this);
    this.mode = provider.initialMode(document);
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: this.resourceRoots() };
    webview.html = this.html();

    this.disposables.push(
      webview.onDidReceiveMessage((message: WebviewMessage) => this.onMessage(message)),
      panel.onDidChangeViewState(() => {
        if (panel.visible) this.sync.becameVisible();
        if (!panel.active) this.focused = false;
        provider.sessionChanged();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document !== document) return;
        const reason =
          e.reason === vscode.TextDocumentChangeReason.Undo ? 'undo' : e.reason === vscode.TextDocumentChangeReason.Redo ? 'redo' : undefined;
        this.sync.documentChanged(reason);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('seamlessMarkdown', document.uri) || EDITOR_LOOK_SETTINGS.some((key) => e.affectsConfiguration(key, document.uri))) this.postConfig();
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.postConfig()),
    );
  }

  /* ---------- SyncTarget ---------- */

  getText(): string {
    return this.document.getText();
  }

  applyChanges(changes: readonly TextChange[]): Thenable<boolean> {
    const eol = this.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const edit = new vscode.WorkspaceEdit();
    for (const c of changes) {
      const text = eol === '\n' ? c.insert : c.insert.replace(/\n/g, eol);
      edit.replace(this.document.uri, new vscode.Range(c.fromLine, c.fromCh, c.toLine, c.toCh), text);
    }
    return vscode.workspace.applyEdit(edit);
  }

  post(message: HostMessage): void {
    void this.panel.webview.postMessage(message);
  }

  isVisible(): boolean {
    return this.panel.visible;
  }

  log(message: string): void {
    this.provider.log(`[${vscode.workspace.asRelativePath(this.document.uri)}] ${message}`);
  }

  /* ---------- messages ---------- */

  send(id: CommandId, arg?: unknown): void {
    this.post({ type: 'command', id, arg });
  }

  /** Sends the settings to the editor again, after one of them changed. */
  postConfig(): void {
    this.post({ type: 'config', config: readConfig(this.document.uri, this.provider.exportState) });
  }

  /** Handles a message as if the editor had sent it (for the tests). */
  receive(message: WebviewMessage): void {
    this.onMessage(message);
  }

  private onMessage(message: WebviewMessage): void {
    switch (message.type) {
      case 'ready': {
        const { text, epoch } = this.sync.start();
        const folder = vscode.workspace.getWorkspaceFolder(this.document.uri);
        const webview = this.panel.webview;
        this.post({
          type: 'init',
          text,
          epoch,
          mode: this.mode,
          config: readConfig(this.document.uri, this.provider.exportState),
          baseUri: webview.asWebviewUri(vscode.Uri.joinPath(this.document.uri, '..')).toString(),
          rootUri: folder ? webview.asWebviewUri(folder.uri).toString() : null,
          isMac: process.platform === 'darwin',
          outlineOpen: this.provider.outline.open,
          outlineWidth: this.provider.outline.width,
          test: this.provider.context.extensionMode === vscode.ExtensionMode.Test || undefined,
        });
        this.ready = true;
        for (const done of this.readyWaiters.splice(0)) done();
        if (this.pendingAnchor) this.send('revealAnchor', this.pendingAnchor);
        this.pendingAnchor = undefined;
        if (this.pendingLine !== undefined) this.send('revealLine', this.pendingLine);
        this.pendingLine = undefined;
        break;
      }
      case 'edit':
        void this.sync.receiveEdit(message.epoch, message.changes);
        break;
      case 'flushed':
      case 'debugState':
      case 'selectionState':
      case 'copied':
      case 'clipboardState':
      case 'imagePng':
      case 'pasteableHtml':
        this.waiters.get(message.reqId)?.(message);
        this.waiters.delete(message.reqId);
        break;
      case 'focus':
        this.focused = message.focused;
        this.provider.sessionChanged();
        break;
      case 'modeChanged':
        this.mode = message.mode;
        this.provider.rememberMode(this.document, message.mode);
        this.provider.sessionChanged();
        break;
      case 'outlineChanged':
        void this.provider.outline.rememberOpen(message.open === true);
        break;
      case 'outlineResized':
        void this.provider.outline.rememberWidth(message.width);
        break;
      case 'stats':
        this.stats = { words: message.words, chars: message.chars, selWords: message.selWords };
        this.provider.sessionChanged();
        break;
      case 'openLink':
        void this.provider.openLink(this, message.href);
        break;
      case 'openWikiLink':
        void this.provider.openWikiLink(this, String(message.target ?? ''), String(message.heading ?? ''));
        break;
      case 'export':
        // The toolbar's Export menu. Anything but the three known actions is ignored.
        if (EXPORT_ACTIONS.includes(message.action)) this.provider.exportHandler?.(this, message.action);
        break;
      case 'request':
        void this.onRequest(message.reqId, message.kind, message.payload);
        break;
      case 'log':
        this.log(`webview ${message.level}: ${message.message}`);
        break;
    }
  }

  private async onRequest(reqId: number, kind: string, payload: unknown): Promise<void> {
    try {
      let data: unknown;
      switch (kind) {
        case 'saveImage': {
          const p = payload as SaveImagePayload;
          data = await saveImage(this.document, String(p.name ?? ''), String(p.base64 ?? ''));
          break;
        }
        case 'listFiles':
          data = { files: await listFiles(this.document, !!(payload as ListFilesPayload)?.imagesOnly) };
          break;
        case 'pickImage':
          data = { items: await pickImages(this.document) };
          break;
        case 'resolveUris': {
          const uris = (payload as ResolveUrisPayload)?.uris;
          data = { items: await resolveUris(this.document, Array.isArray(uris) ? uris.map(String) : []) };
          break;
        }
        case 'checkLinks': {
          const targets = (payload as CheckLinksPayload)?.targets;
          const wanted = Array.isArray(targets) ? targets.map((t) => ({ path: String(t?.path ?? ''), anchor: String(t?.anchor ?? ''), wiki: t?.wiki === true })) : [];
          data = { issues: await this.provider.links.check(this.document.uri, wanted) } satisfies CheckLinksResult;
          break;
        }
        case 'listNotes':
          data = { notes: await this.provider.notes.list(this.document.uri) } satisfies ListNotesResult;
          break;
        case 'noteHeadings':
          data = { headings: await this.provider.notes.headings(this.document.uri, String((payload as NoteHeadingsPayload)?.name ?? '')) };
          break;
        default:
          throw new Error(`Unknown request: ${kind}`);
      }
      this.post({ type: 'response', reqId, ok: true, data });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'response', reqId, ok: false, error: message });
      void vscode.window.showWarningMessage(`Seamless Markdown: ${message}`);
    }
  }

  private ask<T>(message: (reqId: number) => HostMessage, timeoutMs: number): Promise<T | undefined> {
    const reqId = this.nextId++;
    return new Promise<T | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(reqId);
        resolve(undefined);
      }, timeoutMs);
      this.waiters.set(reqId, (value) => {
        clearTimeout(timer);
        resolve(value as T);
      });
      this.post(message(reqId));
    });
  }

  /** Makes sure everything typed so far has reached the document. */
  async flush(): Promise<void> {
    if (this.ready && this.panel.visible) await this.ask((reqId) => ({ type: 'flush', reqId }), 400);
    await this.sync.drain();
  }

  whenReady(): Promise<void> {
    return this.ready ? Promise.resolve() : new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  debugState(): Promise<DebugState | undefined> {
    return this.ask<DebugState>((reqId) => ({ type: 'debugRequest', reqId }), 3000);
  }

  /** The Markdown the user has selected, or an empty string. */
  async selectedText(): Promise<string> {
    if (!this.ready) return '';
    const reply = await this.ask<{ text: string }>((reqId) => ({ type: 'selectionRequest', reqId }), 1000);
    return reply?.text ?? '';
  }

  /**
   * Has the editor put formatted text on the clipboard: only a page can write `text/html`
   * there, the extension host can write plain text and nothing else. The editor has to be
   * visible and focused for it, so it is brought to the front first.
   */
  async copyRich(html: string, text: string): Promise<RichCopyResult> {
    return this.copyToClipboard((reqId) => ({ type: 'copyRich', reqId, html, text }));
  }

  /** Has the editor put a picture, given as a data URI, on the clipboard as an image. */
  async copyImage(src: string, alt: string): Promise<RichCopyResult> {
    return this.copyToClipboard((reqId) => ({ type: 'copyImage', reqId, src, alt }));
  }

  private async copyToClipboard(message: (reqId: number) => HostMessage): Promise<RichCopyResult> {
    if (!this.ready) return { ok: false, error: 'the editor is still loading' };
    let result: RichCopyResult = { ok: false, error: 'the editor did not answer' };
    for (let round = 0; round < 2 && !result.ok; round++) {
      // Revealing the panel hands the keyboard focus to the page, also when its tab is the
      // active one already: after a command from the palette or a menu the tab is active
      // but the page inside it does not have the focus yet, and may not use the clipboard.
      this.panel.reveal(undefined, false);
      await new Promise((resolve) => setTimeout(resolve, round ? 400 : 150));
      const reply = await this.ask<{ result: RichCopyResult }>(message, 4000);
      if (reply) result = reply.result;
    }
    return result;
  }

  /** The PNG that Copy Image would make of a picture (for the tests). */
  debugImagePng(src: string): Promise<Extract<WebviewMessage, { type: 'imagePng' }> | undefined> {
    return this.ask((reqId) => ({ type: 'debugImagePng', reqId, src }), 8000);
  }

  /** The HTML that a formatted copy would put on the clipboard (for the tests). */
  debugPasteableHtml(html: string): Promise<Extract<WebviewMessage, { type: 'pasteableHtml' }> | undefined> {
    return this.ask((reqId) => ({ type: 'debugPasteableHtml', reqId, html }), 8000);
  }

  /** What the editor reads from the clipboard (for the tests). */
  debugClipboard(): Promise<Extract<WebviewMessage, { type: 'clipboardState' }> | undefined> {
    return this.ask((reqId) => ({ type: 'debugClipboard', reqId }), 4000);
  }

  revealAnchor(anchor: string): void {
    if (this.ready) this.send('revealAnchor', anchor);
    else this.pendingAnchor = anchor;
  }

  revealLine(line: number): void {
    if (this.ready) this.send('revealLine', line);
    else this.pendingLine = line;
  }

  /* ---------- set-up ---------- */

  private resourceRoots(): vscode.Uri[] {
    const roots = [vscode.Uri.joinPath(this.provider.context.extensionUri, 'dist'), vscode.Uri.joinPath(this.document.uri, '..')];
    // Workspace folders let "../images/x.png" and "/images/x.png" resolve inside the project.
    if (vscode.workspace.getWorkspaceFolder(this.document.uri)) {
      for (const folder of vscode.workspace.workspaceFolders ?? []) roots.push(folder.uri);
    }
    return roots;
  }

  private html(): string {
    const webview = this.panel.webview;
    const dist = vscode.Uri.joinPath(this.provider.context.extensionUri, 'dist');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    const nonce = randomBytes(18).toString('base64');
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data: blob:`,
      // KaTeX and Mermaid put style attributes on what they draw. Scripts stay nonce-only,
      // and document content is never inserted as HTML.
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="mdl-nonce" content="${nonce}">
<link rel="stylesheet" href="${style}">
<title>Seamless Markdown</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
    for (const resolve of this.waiters.values()) resolve(undefined);
    this.waiters.clear();
  }
}

export class MarkdownEditorProvider implements vscode.CustomTextEditorProvider {
  private readonly sessions = new Set<Session>();
  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when the active session, its mode, focus or statistics change. */
  readonly onDidChange = this.changed.event;
  private readonly channel = vscode.window.createOutputChannel('Seamless Markdown');
  /** Looks at the file system for broken links and publishes them as diagnostics. */
  readonly links: LinkChecker;

  /** Whether PDF export is available; shown by the Export menu of every editor. */
  exportState: ExportState = { canExportPdf: false, exportPdfHint: '' };
  /** Runs what the Export menu of an editor asked for. Set by the extension once the commands exist. */
  exportHandler: ((session: Session, action: ExportAction) => void) | undefined;

  setExportState(state: ExportState): void {
    this.exportState = state;
    for (const session of this.sessions) if (session.ready) session.postConfig();
  }

  /** The file watchers the link checker and the index of notes share. */
  readonly watch = new FileWatch();
  /** The Markdown files that wiki links can point to. Does nothing while wiki links are off. */
  readonly notes = new NoteIndex(this.watch);

  constructor(readonly context: vscode.ExtensionContext) {
    this.outline = new OutlineMemory(context.globalState);
    this.links = new LinkChecker(
      () => {
        for (const session of this.sessions) if (session.ready) session.send('recheckLinks');
      },
      this.watch,
      this.notes,
    );
    context.subscriptions.push(this.changed, this.channel, this.links, this.notes, this.watch);
  }

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
    const session = new Session(this, document, panel);
    this.sessions.add(session);
    this.links.adopt(document);
    panel.onDidDispose(() => {
      this.sessions.delete(session);
      session.dispose();
      this.sessionChanged();
    });
    this.sessionChanged();
    void this.offerDefault();
  }

  log(message: string): void {
    this.channel.appendLine(message);
  }

  /** The session of the editor tab that is active in the window. */
  get active(): Session | undefined {
    for (const s of this.sessions) if (s.panel.active) return s;
    return undefined;
  }

  sessionsFor(uri: vscode.Uri): Session[] {
    const key = uri.toString();
    return [...this.sessions].filter((s) => s.document.uri.toString() === key);
  }

  sessionChanged(): void {
    const active = this.active;
    void vscode.commands.executeCommand('setContext', 'seamlessMarkdown.focus', !!active?.focused);
    this.changed.fire();
  }

  /* ---------- modes ---------- */

  private modeKey(document: vscode.TextDocument): string {
    return `mode:${document.uri.toString()}`;
  }

  initialMode(document: vscode.TextDocument): Mode {
    const config = vscode.workspace.getConfiguration('seamlessMarkdown', document.uri);
    const fallback = readConfig(document.uri, this.exportState).defaultMode;
    if (!config.get<boolean>('rememberModePerFile', true)) return fallback;
    const saved = this.context.workspaceState.get<string>(this.modeKey(document));
    return saved && (MODES as readonly string[]).includes(saved) ? (saved as Mode) : fallback;
  }

  rememberMode(document: vscode.TextDocument, mode: Mode): void {
    void this.context.workspaceState.update(this.modeKey(document), mode);
  }

  /* ---------- outline panel ---------- */

  /**
   * Whether the outline panel inside the editor starts open, and how wide. Remembered for the
   * user, not the workspace, so it follows them across files and windows.
   */
  readonly outline: OutlineMemory;

  /* ---------- links ---------- */

  async openLink(session: Session, href: string): Promise<void> {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1]?.toLowerCase();
    if (scheme) {
      // Only ordinary web and mail links leave the editor.
      if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') {
        await vscode.env.openExternal(vscode.Uri.parse(href, true));
      } else {
        void vscode.window.showWarningMessage(`Seamless Markdown does not open "${scheme}:" links.`);
      }
      return;
    }
    const hash = href.indexOf('#');
    const rawPath = hash >= 0 ? href.slice(0, hash) : href;
    const anchor = hash >= 0 ? href.slice(hash + 1) : '';
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      path = rawPath;
    }
    const docDir = vscode.Uri.joinPath(session.document.uri, '..');
    const folder = vscode.workspace.getWorkspaceFolder(session.document.uri);
    const target = path.startsWith('/') ? vscode.Uri.joinPath(folder?.uri ?? docDir, path) : vscode.Uri.joinPath(docDir, path);
    let stat: vscode.FileStat;
    try {
      stat = await vscode.workspace.fs.stat(target);
    } catch {
      void vscode.window.showWarningMessage(`Linked file not found: ${path}`);
      return;
    }
    if (stat.type & vscode.FileType.Directory) {
      await vscode.commands.executeCommand('revealInExplorer', target);
    } else if (/\.(md|markdown|mdown|mkd)$/i.test(target.path)) {
      await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
      if (anchor) for (const s of this.sessionsFor(target)) s.revealAnchor(anchor);
    } else {
      await vscode.commands.executeCommand('vscode.open', target);
    }
  }

  /**
   * Opens the note a wiki link names and jumps to the heading, if one is given.
   *
   * The name is text from a document, so it is never used as a path to open: it is looked
   * up among the notes of the folders the document belongs to, and only such a note is
   * opened. A note that does not exist can be created, as a plain file directly in the
   * folder of the linking document, and only after `confirm` has agreed.
   */
  async openWikiLink(
    session: Session,
    target: string,
    heading: string,
    confirm: (name: string, location: vscode.Uri) => Thenable<boolean> = confirmNewNote,
  ): Promise<vscode.Uri | undefined> {
    const from = session.document.uri;
    if (!wikiLinksEnabled(from)) return undefined;
    const name = target.trim();
    let uri: vscode.Uri | undefined = name ? undefined : from;
    if (!uri) {
      const found = await this.notes.resolve(from, name);
      if (found.status === 'found') {
        uri = found.uri;
      } else if (found.status === 'ambiguous') {
        const items = found.uris.map((u) => ({ label: vscode.workspace.asRelativePath(u, false), uri: u }));
        uri = (await vscode.window.showQuickPick(items, { placeHolder: `Several notes are called "${name}"` }))?.uri;
      } else {
        const location = this.notes.locationFor(from, name);
        if (!location) {
          void vscode.window.showWarningMessage(
            /[\\/]/.test(name)
              ? `There is no note "${name}". A note in another folder is not created from a link; create the file first.`
              : `There is no note "${name}", and that name cannot be used for a file.`,
          );
          return undefined;
        }
        if (!(await confirm(name, location))) return undefined;
        if (!(await this.notes.create(location))) {
          void vscode.window.showWarningMessage(`The note "${name}" could not be created.`);
          return undefined;
        }
        uri = location;
      }
    }
    if (!uri) return undefined;
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    if (heading) for (const s of this.sessionsFor(uri)) s.revealAnchor(encodeURIComponent(heading));
    return uri;
  }

  /** Opens a note in this editor with the cursor on a line. */
  async openAtLine(uri: vscode.Uri, line: number): Promise<void> {
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    for (const s of this.sessionsFor(uri)) s.revealLine(line);
  }

  /* ---------- default editor ---------- */

  isDefault(): boolean {
    const associations = vscode.workspace.getConfiguration('workbench').get<Record<string, string>>('editorAssociations') ?? {};
    return associations['*.md'] === VIEW_TYPE;
  }

  async setDefault(enable: boolean): Promise<void> {
    const config = vscode.workspace.getConfiguration('workbench');
    const current = { ...(config.inspect<Record<string, string>>('editorAssociations')?.globalValue ?? {}) };
    if (enable) {
      current['*.md'] = VIEW_TYPE;
      current['*.markdown'] = VIEW_TYPE;
    } else {
      for (const key of Object.keys(current)) if (current[key] === VIEW_TYPE) delete current[key];
    }
    await config.update('editorAssociations', Object.keys(current).length ? current : undefined, vscode.ConfigurationTarget.Global);
  }

  private async offerDefault(): Promise<void> {
    const key = 'askedAboutDefault';
    if (this.context.extensionMode === vscode.ExtensionMode.Test) return;
    if (this.context.globalState.get<boolean>(key) || this.isDefault()) return;
    if (!vscode.workspace.getConfiguration('seamlessMarkdown').get<boolean>('promptToSetDefault', true)) return;
    await this.context.globalState.update(key, true);
    const yes = 'Use as default';
    const choice = await vscode.window.showInformationMessage(
      'Open Markdown files with Seamless Markdown by default? You can change this later with "Seamless Markdown: Stop Using as Default Editor".',
      yes,
      'Not now',
    );
    if (choice === yes) await this.setDefault(true);
  }
}

import * as vscode from 'vscode';
import { type CommandId, type HostMessage, type Mode, MODE_LABELS, MODES, VIEW_TYPE, type WebviewMessage } from '../shared/protocol';
import { buildOutline, extractHeadings } from '../shared/textUtil';
import { type ImageMenuContext, imageDataUri } from './copyImage';
import { copyFormatted, emailDocument } from './email';
import { detectBrowser, type ExportContext, exportHtml, exportPdf, lastExport, removeTempFiles, wikiHrefs } from './export';
import { isNotePath } from '../shared/wikiLinks';
import { BacklinksProvider } from './backlinks';
import { listFiles, resolveUris, saveImage } from './images';
import { MarkdownEditorProvider, type Session } from './markdownEditorProvider';
import { OutlineProvider } from './outline';
import { renderer, rendererLoaded } from './renderer';
import { insertTocInTextEditor, updateToc, updateTocOnSave } from './toc';
import { stubUi, ui } from './ui';

/** Command name (after "seamlessMarkdown.") → what the webview is asked to do. */
const EDITOR_COMMANDS: Record<string, [CommandId, unknown?]> = {
  toggleBold: ['bold'],
  toggleItalic: ['italic'],
  toggleStrikethrough: ['strike'],
  toggleInlineCode: ['code'],
  insertLink: ['link'],
  insertImage: ['image'],
  insertTable: ['table'],
  insertCodeBlock: ['codeBlock'],
  insertRule: ['rule'],
  toggleBulletList: ['bulletList'],
  toggleNumberedList: ['orderedList'],
  toggleTaskList: ['taskList'],
  toggleTask: ['toggleTask'],
  toggleQuote: ['quote'],
  headingIncrease: ['headingUp'],
  headingDecrease: ['headingDown'],
  heading1: ['heading', 1],
  heading2: ['heading', 2],
  heading3: ['heading', 3],
  find: ['find'],
  cycleMode: ['cycleMode'],
  rawMode: ['setMode', 'raw'],
  halfPreviewMode: ['setMode', 'half'],
  fullPreviewMode: ['setMode', 'full'],
  toggleOutline: ['toggleOutline'],
};

function activeMarkdownUri(): vscode.Uri | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === 'markdown') return editor.document.uri;
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) return input.uri;
  return undefined;
}

export function activate(context: vscode.ExtensionContext): unknown {
  const provider = new MarkdownEditorProvider(context);
  const register = (name: string, run: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(`seamlessMarkdown.${name}`, run));

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
  );

  for (const [name, [id, arg]] of Object.entries(EDITOR_COMMANDS)) {
    register(name, () => provider.active?.send(id, arg));
  }

  /** Closes the other tab of the same file in the active group, so switching editors replaces in place. */
  const closeOther = async (uri: vscode.Uri, isOther: (input: unknown) => boolean) => {
    const key = uri.toString();
    const tabs = vscode.window.tabGroups.activeTabGroup.tabs.filter((tab) => {
      const input = tab.input;
      return isOther(input) && (input as { uri: vscode.Uri }).uri.toString() === key;
    });
    if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
  };

  register('openWith', async (uri?: vscode.Uri) => {
    const target = uri ?? activeMarkdownUri();
    if (!target) {
      void vscode.window.showInformationMessage('Open a Markdown file first.');
      return;
    }
    await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    await closeOther(target, (input) => input instanceof vscode.TabInputText);
  });

  register('openSource', async () => {
    const session = provider.active;
    if (!session) return;
    const uri = session.document.uri;
    await session.flush();
    await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
    await closeOther(uri, (input) => input instanceof vscode.TabInputCustom && input.viewType === VIEW_TYPE);
  });

  // VS Code owns the undo history of the document. Typing is sent in short bursts, so
  // anything still unsent has to arrive before undo, redo or save runs.
  const afterFlush = (command: string) => async () => {
    try {
      await provider.active?.flush();
    } finally {
      await vscode.commands.executeCommand(command);
    }
  };
  register('undo', afterFlush('undo'));
  register('redo', afterFlush('redo'));
  register('save', afterFlush('workbench.action.files.save'));

  register('pickMode', async () => {
    const session = provider.active;
    if (!session) return;
    const items = MODES.map((mode) => ({ label: MODE_LABELS[mode], description: mode === session.mode ? 'current' : '', mode }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Editor mode' });
    if (pick) session.send('setMode', pick.mode);
  });

  register('goToHeading', async () => {
    const session = provider.active;
    if (!session) return;
    await session.flush();
    const headings = extractHeadings(session.document.getText());
    if (!headings.length) {
      void vscode.window.showInformationMessage('This document has no headings.');
      return;
    }
    const items = headings.map((h) => ({ label: `${'    '.repeat(h.level - 1)}${h.text}`, description: `H${h.level}`, line: h.line }));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: 'Go to heading',
      onDidSelectItem: (item) => session.send('revealLine', (item as (typeof items)[number]).line),
    });
    if (pick) session.send('revealLine', pick.line);
    session.send('focus');
  });

  register('revealLine', (line: number) => {
    const session = provider.active;
    if (!session || typeof line !== 'number') return;
    session.send('revealLine', line);
  });

  const outline = new OutlineProvider(provider);
  context.subscriptions.push(outline, vscode.window.registerTreeDataProvider('seamlessMarkdown.outline', outline));

  const backlinks = new BacklinksProvider(provider);
  context.subscriptions.push(backlinks, vscode.window.registerTreeDataProvider('seamlessMarkdown.backlinks', backlinks));
  register('openBacklink', (uri: unknown, line: unknown) => {
    if (uri instanceof vscode.Uri && isNotePath(uri.path)) return provider.openAtLine(uri, typeof line === 'number' ? line : 0);
    return undefined;
  });

  /* ---------- copy and export ---------- */
  // These need a document, not an editor of ours: they also work from the plain text editor
  // and from the Explorer. Every path ends with a file, a copy, or a message saying why not.

  /** The document a command is about: the one handed over, the active editor of ours, or the active Markdown tab. */
  const documentFor = async (resource: unknown): Promise<vscode.TextDocument | undefined> => {
    try {
      if (resource instanceof vscode.Uri) return await vscode.workspace.openTextDocument(resource);
      const session = provider.active;
      if (session) return session.document;
      const editor = vscode.window.activeTextEditor;
      if (editor && (editor.document.languageId === 'markdown' || isNotePath(editor.document.uri.path))) return editor.document;
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      if (input instanceof vscode.TabInputCustom && input.viewType === VIEW_TYPE) return await vscode.workspace.openTextDocument(input.uri);
    } catch (err) {
      void ui.error(`The file could not be opened: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
    void ui.info('Open a Markdown file first: there is nothing to export or copy here.');
    return undefined;
  };

  /** Typing that an editor of ours has not sent yet belongs in the export. */
  const flush = async (document: vscode.TextDocument) => {
    await Promise.all(provider.sessionsFor(document.uri).map((session) => session.flush().catch(() => undefined)));
  };

  let browser = detectBrowser();
  const exportContext: ExportContext = { dist: vscode.Uri.joinPath(context.extensionUri, 'dist').fsPath, browser: () => browser, notes: provider.notes };
  // PDF export is offered only while a browser that can print is there. The context key says
  // "unavailable" rather than "available" so that the command is not hidden before this
  // extension has been activated and had the chance to look.
  const announceBrowser = () => {
    browser = detectBrowser();
    void vscode.commands.executeCommand('setContext', 'seamlessMarkdown.pdfUnavailable', !browser.path);
    provider.setExportState({ canExportPdf: !!browser.path, exportPdfHint: browser.reason ?? '' });
  };
  announceBrowser();
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('seamlessMarkdown.export.browserPath')) announceBrowser();
    }),
  );

  const exporting = (what: string, run: (document: vscode.TextDocument, context: ExportContext) => Promise<vscode.Uri | undefined>) => async (resource?: unknown) => {
    const document = await documentFor(resource);
    if (!document) return undefined;
    try {
      await flush(document);
      return await run(document, exportContext);
    } catch (err) {
      void ui.error(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
  const runExportHtml = exporting('The HTML export', exportHtml);
  const runExportPdf = exporting('The PDF export', exportPdf);
  register('exportHtml', runExportHtml);
  register('exportPdf', runExportPdf);
  context.subscriptions.push({ dispose: removeTempFiles });

  /** Copies the selection, or else the whole document, as an HTML fragment. */
  const copyAsHtml = async (resource?: unknown, from?: Session) => {
    const document = from?.document ?? (await documentFor(resource));
    if (!document) return;
    try {
      await flush(document);
      const session = from ?? provider.sessionsFor(document.uri).find((s) => s === provider.active);
      const editor = vscode.window.activeTextEditor;
      const selected = session ? await session.selectedText() : editor && editor.document === document ? editor.document.getText(editor.selection) : '';
      const text = selected || document.getText();
      // A copied fragment has no folder, so with wiki links on a note is copied as its text.
      const { html } = renderer().renderMarkdown(text, { wikiLinks: await wikiHrefs(document, text, provider.notes, false) });
      await vscode.env.clipboard.writeText(html);
      vscode.window.setStatusBarMessage(selected ? 'Copied the selection as HTML' : 'Copied the document as HTML', 3000);
    } catch (err) {
      void ui.error(`Copy as HTML failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  register('copyAsHtml', (resource?: unknown) => copyAsHtml(resource));

  /** Copies the document as formatted text, and for Email Document opens a new message. See src/extension/email.ts. */
  const pasting =
    (name: string, run: typeof emailDocument | typeof copyFormatted) =>
    async (resource?: unknown, from?: Session): Promise<'formatted' | 'plain' | undefined> => {
      const document = from?.document ?? (await documentFor(resource));
      if (!document) return undefined;
      try {
        await flush(document);
        // The editor the user is in, if it shows this document; otherwise any editor of ours that does.
        const sessions = provider.sessionsFor(document.uri);
        const current = from ?? sessions.find((s) => s === provider.active);
        return await run(document, {
          session: current ?? sessions[0],
          useSelection: current !== undefined,
          notes: provider.notes,
          openInEditor: (uri) => vscode.commands.executeCommand('seamlessMarkdown.openWith', uri),
        });
      } catch (err) {
        void ui.error(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    };
  const runEmail = pasting('Email Document', emailDocument);
  const runCopyFormatted = pasting('Copy as Formatted Text', copyFormatted);
  register('emailDocument', (resource?: unknown) => runEmail(resource));
  register('copyFormatted', (resource?: unknown) => runCopyFormatted(resource));

  // Copy Image, from the right-click menu on a picture in the editor. See src/extension/copyImage.ts.
  register('copyImage', async (context?: ImageMenuContext) => {
    const session = provider.active;
    const src = typeof context?.imageSrc === 'string' ? context.imageSrc : '';
    if (!session || !src) return false;
    const alt = typeof context?.imageAlt === 'string' ? context.imageAlt : '';
    try {
      const result = await session.copyImage(await imageDataUri(session.document, src), alt);
      if (result.ok) vscode.window.setStatusBarMessage('Copied the image', 3000);
      else void ui.error(`The image could not be copied: ${result.error}.`);
      return result.ok;
    } catch (err) {
      void ui.error(`The image could not be copied: ${err instanceof Error ? err.message : String(err)}.`);
      return false;
    }
  });

  // The Export menu in the toolbar of an editor.
  provider.exportHandler = (session, action) => {
    if (action === 'html') void runExportHtml(session.document.uri);
    else if (action === 'pdf') void runExportPdf(session.document.uri);
    else if (action === 'email') void runEmail(undefined, session);
    else if (action === 'copyFormatted') void runCopyFormatted(undefined, session);
    else void copyAsHtml(undefined, session);
  };

  /* ---------- table of contents ---------- */
  // Both commands also work in the plain text editor.
  const markdownTextEditor = () => {
    const editor = vscode.window.activeTextEditor;
    return editor && editor.document.languageId === 'markdown' ? editor : undefined;
  };
  register('insertTableOfContents', async () => {
    const session = provider.active;
    if (session) return session.send('toc');
    const editor = markdownTextEditor();
    if (editor) await insertTocInTextEditor(editor);
  });
  register('updateTableOfContents', async () => {
    const session = provider.active;
    const document = session?.document ?? markdownTextEditor()?.document;
    if (!document) return;
    await session?.flush();
    const result = await updateToc(document);
    if (result === 'missing') {
      void vscode.window.showInformationMessage('This document has no table of contents. Add one with "Seamless Markdown: Insert Table of Contents".');
    } else if (result === 'unchanged') {
      vscode.window.setStatusBarMessage('The table of contents is up to date', 3000);
    } else if (result === 'refused') {
      void vscode.window.showWarningMessage('The table of contents could not be updated: the document cannot be edited.');
    }
  });
  context.subscriptions.push(updateTocOnSave(provider));

  register('setAsDefault', async () => {
    await provider.setDefault(true);
    void vscode.window.showInformationMessage('Markdown files now open with Seamless Markdown.');
  });
  register('unsetAsDefault', async () => {
    await provider.setDefault(false);
    void vscode.window.showInformationMessage('Markdown files open with the standard text editor again.');
  });

  /* ---------- status bar ---------- */
  const modeItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
  modeItem.command = 'seamlessMarkdown.pickMode';
  modeItem.name = 'Seamless Markdown: Mode';
  const countItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  countItem.name = 'Seamless Markdown: Word Count';
  context.subscriptions.push(modeItem, countItem);

  const refresh = () => {
    const session = provider.active;
    if (!session) {
      modeItem.hide();
      countItem.hide();
      return;
    }
    modeItem.text = `$(markdown) ${MODE_LABELS[session.mode]}`;
    modeItem.tooltip = 'Seamless Markdown mode. Click to change.';
    modeItem.show();
    const { words, chars, selWords } = session.stats;
    const minutes = Math.max(1, Math.round(words / 230));
    countItem.text = selWords ? `${selWords} of ${words} words` : `${words} words · ${minutes} min read`;
    countItem.tooltip = `${words} words, ${chars} characters`;
    countItem.show();
  };
  context.subscriptions.push(provider.onDidChange(refresh));
  refresh();

  if (context.extensionMode !== vscode.ExtensionMode.Test) return undefined;

  // Hooks for the integration tests. The dialogs are answered and recorded; everything else is the real thing.
  const uiStub = stubUi();
  lastExport.keep = true;
  const only = async (uri: vscode.Uri): Promise<Session> => {
    for (let i = 0; i < 100; i++) {
      const session = provider.sessionsFor(uri)[0];
      if (session) {
        await session.whenReady();
        return session;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`No Seamless Markdown editor is open for ${uri.toString()}`);
  };
  return {
    sessionCount: (uri: vscode.Uri) => provider.sessionsFor(uri).length,
    whenReady: async (uri: vscode.Uri) => void (await only(uri)),
    post: async (uri: vscode.Uri, message: HostMessage) => (await only(uri)).post(message),
    command: async (uri: vscode.Uri, id: CommandId, arg?: unknown) => (await only(uri)).send(id, arg),
    flush: async (uri: vscode.Uri) => (await only(uri)).flush(),
    state: async (uri: vscode.Uri) => (await only(uri)).debugState(),
    imagePng: async (uri: vscode.Uri, src: string) => (await only(uri)).debugImagePng(src),
    pasteableHtml: async (uri: vscode.Uri, html: string) => (await only(uri)).debugPasteableHtml(html),
    imageDataUri: async (uri: vscode.Uri, src: string) => imageDataUri((await only(uri)).document, src),
    states: async (uri: vscode.Uri) => Promise.all(provider.sessionsFor(uri).map((s) => s.debugState())),
    mode: async (uri: vscode.Uri): Promise<Mode> => (await only(uri)).mode,
    /** Whether the outline panel is remembered as open; `set` changes that first (undefined forgets it). */
    outlineRemembered: async (_uri: vscode.Uri | undefined, set?: boolean | null) => {
      if (set !== undefined) await provider.outline.rememberOpen(set === null ? undefined : set);
      return provider.outline.open;
    },
    /** The outline panel's remembered width; `set` changes that first (null forgets it). */
    outlineWidthRemembered: async (set?: number | null) => {
      if (set !== undefined) await provider.outline.rememberWidth(set ?? undefined);
      return provider.outline.width;
    },
    rendererLoaded: () => rendererLoaded(),
    /** Answers the next save dialog with `target` (undefined cancels it) and forgets what was shown before. */
    answerSaveDialog: (target: vscode.Uri | undefined) => {
      uiStub.reset();
      uiStub.saveAnswers.push(target);
    },
    /** Presses this button on the next notification that offers it. */
    choose: (_uri: vscode.Uri | undefined, button: string) => void uiStub.choices.push(button),
    /** The dialogs and notifications shown since the last `answerSaveDialog` or `resetUi`. */
    shown: () => uiStub.log.map((entry) => ({ ...entry })),
    resetUi: () => uiStub.reset(),
    /** The HTML the last export rendered (what a PDF was printed from). */
    lastExportHtml: () => lastExport.html,
    /** What the editor can read from the clipboard: its flavours, the HTML and the plain text. */
    clipboard: async (uri: vscode.Uri) => (await only(uri)).debugClipboard(),
    /** Makes the next attempts to open a link report that nothing could open it. */
    failToOpen: () => void (uiStub.openFails = true),
    /** The browser the export would use right now, or why there is none. */
    exportBrowser: () => ({ ...browser }),
    /** Handles a message as if the editor's toolbar had sent it. */
    fromWebview: async (uri: vscode.Uri, message: WebviewMessage) => (await only(uri)).receive(message),
    outline: async (uri: vscode.Uri) => buildOutline(extractHeadings((await only(uri)).document.getText())),
    openLink: async (uri: vscode.Uri, href: string) => provider.openLink(await only(uri), href),
    saveImage: async (uri: vscode.Uri, name: string, base64: string) => saveImage((await only(uri)).document, name, base64),
    listFiles: async (uri: vscode.Uri, imagesOnly: boolean) => listFiles((await only(uri)).document, imagesOnly),
    resolveUris: async (uri: vscode.Uri, uris: string[]) => resolveUris((await only(uri)).document, uris),
    checkLinks: async (uri: vscode.Uri, targets: { path: string; anchor: string; wiki?: boolean }[]) => provider.links.check(uri, targets),
    listNotes: async (uri: vscode.Uri) => provider.notes.list(uri),
    noteHeadings: async (uri: vscode.Uri, name: string) => provider.notes.headings(uri, name),
    backlinks: async (uri: vscode.Uri) => (await provider.notes.backlinks(uri)).map((link) => ({ path: link.uri.fsPath, lines: link.lines })),
    /** What the Backlinks view shows right now, as file names. */
    backlinksView: async () => (await backlinks.getChildren()).map((node) => (node.kind === 'file' ? node.link.uri.fsPath : '')),
    resolveNote: async (uri: vscode.Uri, name: string) => {
      const found = await provider.notes.resolve(uri, name);
      return found.status === 'found' ? found.uri.fsPath : found.status;
    },
    /** Creates a note as a link would, without asking; the path of the file that is there afterwards. */
    createNote: async (uri: vscode.Uri, name: string) => {
      const location = provider.notes.locationFor(uri, name);
      return location && (await provider.notes.create(location)) ? location.fsPath : undefined;
    },
    /** What the index of notes holds and which folders are watched, to show that nothing runs while wiki links are off. */
    noteIndexState: async () => ({ ...provider.notes.state, watching: provider.watch.watching }),
    openWikiLink: async (uri: vscode.Uri, target: string, heading: string, create: boolean) =>
      provider.openWikiLink(await only(uri), target, heading, async () => create),
    openBacklink: async (uri: vscode.Uri, line: number) => provider.openAtLine(uri, line),
  } satisfies Record<string, (uri: any, ...rest: any[]) => unknown>;
}

export function deactivate(): void {}

export type { WebviewMessage };

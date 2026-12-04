// Messages exchanged between the extension host and the webview editor.
import type { TocOptions } from './toc';

export type Mode = 'raw' | 'half' | 'full';
export const MODES: readonly Mode[] = ['raw', 'half', 'full'];
export const MODE_LABELS: Record<Mode, string> = {
  raw: 'Raw',
  half: 'Half preview',
  full: 'Full preview',
};

export const VIEW_TYPE = 'seamlessMarkdown.editor';

export interface EditorConfig {
  defaultMode: Mode;
  /** Maximum width of the text column in px for the preview modes. 0 means no limit. */
  lineWidth: number;
  fontSize: number;
  fontFamily: string;
  showToolbar: boolean;
  /** Re-pad the pipes of a table whenever one of its cells is edited. */
  tableAutoAlign: boolean;
  /** Convert formatted clipboard content (text/html) to Markdown when pasting. */
  pasteRichText: boolean;
  /** Extra CSS rules applied to the editor. */
  customCss: string;
  /** CSS for code highlighting from the user's `editor.tokenColorCustomizations`. */
  tokenCss: string;
  /** Which headings a table of contents lists, and how. */
  toc: TocOptions;
  /** Turn on the browser's spell checking for the text. */
  spellCheck: boolean;
  /** Underline links whose file or heading does not exist. */
  checkLinks: boolean;
  /** Treat `[[Note]]` as a link to another note. Off by default: it is not standard Markdown. */
  wikiLinks: boolean;
  /** Whether a browser that can print is installed, so **Export as PDF** can be offered. */
  canExportPdf: boolean;
  /** Shown next to the PDF entry of the Export menu while it is not available. */
  exportPdfHint: string;
}

/** What the Export menu of the toolbar asks the host to do. */
export type ExportAction = 'html' | 'pdf' | 'copyFormatted' | 'copyHtml' | 'email';
export const EXPORT_ACTIONS: readonly ExportAction[] = ['html', 'pdf', 'copyFormatted', 'copyHtml', 'email'];

/** How the editor put formatted text on the clipboard: the Clipboard API, or a copy command on a hidden selection. */
export type RichCopyResult = { ok: true; how: 'api' | 'command' } | { ok: false; error: string };

/**
 * One replaced range. Every position refers to the document as it was before the
 * edit, so several changes in one message never shift each other.
 * Offsets count LF-normalised text; line/character pairs are valid for any EOL.
 */
export interface TextChange {
  from: number;
  to: number;
  fromLine: number;
  fromCh: number;
  toLine: number;
  toCh: number;
  /** Replacement text using LF line breaks. */
  insert: string;
}

export type CommandId =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'image'
  | 'table'
  | 'codeBlock'
  | 'rule'
  | 'toc'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'toggleTask'
  | 'quote'
  | 'heading'
  | 'headingUp'
  | 'headingDown'
  | 'find'
  | 'setMode'
  | 'cycleMode'
  | 'revealLine'
  | 'revealAnchor'
  | 'insertImagePaths'
  | 'recheckLinks'
  | 'toggleOutline'
  | 'focus';

export type HostMessage =
  | {
      type: 'init';
      text: string;
      epoch: number;
      mode: Mode;
      config: EditorConfig;
      /** Webview URI of the folder that contains the document, without a trailing slash. */
      baseUri: string;
      /** Webview URI of the workspace folder, used for paths that start with "/". */
      rootUri: string | null;
      isMac: boolean;
      /** Whether the outline panel starts open. Remembered for the user, across files and windows. */
      outlineOpen: boolean;
      /** The width the user gave the outline panel, in pixels; undefined for the default. Remembered like `outlineOpen`. */
      outlineWidth?: number;
      /** Set by the integration tests. Unlocks `debugType` and `debugOutlineWidth`. */
      test?: boolean;
    }
  | { type: 'sync'; text: string; epoch: number }
  | { type: 'patch'; from: number; to: number; insert: string; epoch: number; reason?: 'undo' | 'redo' }
  | { type: 'command'; id: CommandId; arg?: unknown }
  | { type: 'config'; config: EditorConfig }
  | { type: 'flush'; reqId: number }
  | { type: 'debugRequest'; reqId: number }
  /**
   * For the integration tests: types text at the cursor the way a keyboard would, so it
   * waits in the typing burst. Ignored unless the session was started with `test`.
   */
  | { type: 'debugType'; text: string }
  /** For the integration tests: sets the outline panel's width as a drag of its edge would. Ignored unless started with `test`. */
  | { type: 'debugOutlineWidth'; width: number }
  | { type: 'selectionRequest'; reqId: number }
  /** Asks the editor to put this on the clipboard as formatted text (`text/html`) with a plain-text flavour beside it. Answered with `copied`. */
  | { type: 'copyRich'; reqId: number; html: string; text: string }
  /** Asks the editor to put this picture (a data URI) on the clipboard as an image. Answered with `copied`. */
  | { type: 'copyImage'; reqId: number; src: string; alt: string }
  /** For the integration tests: asks what is on the clipboard. Ignored unless the session was started with `test`. */
  | { type: 'debugClipboard'; reqId: number }
  /** For the integration tests: turns a picture into the PNG that Copy Image would copy. Answered with `imagePng`. Ignored unless started with `test`. */
  | { type: 'debugImagePng'; reqId: number; src: string }
  /** For the integration tests: what `copyRich` would put on the clipboard as HTML. Answered with `pasteableHtml`. Ignored unless started with `test`. */
  | { type: 'debugPasteableHtml'; reqId: number; html: string }
  | { type: 'response'; reqId: number; ok: boolean; data?: unknown; error?: string };

export type RequestKind = 'saveImage' | 'listFiles' | 'pickImage' | 'resolveUris' | 'checkLinks' | 'listNotes' | 'noteHeadings';

export interface SaveImagePayload {
  name: string;
  base64: string;
}
export interface ListFilesPayload {
  imagesOnly: boolean;
}
export interface ResolveUrisPayload {
  uris: string[];
}
/** Asks which of these link targets do not exist. The reply has one entry per target, null when it is fine. */
export interface CheckLinksPayload {
  /** `wiki` marks the target of a wiki link: `path` is then a note name. */
  targets: { path: string; anchor: string; wiki?: boolean }[];
}
export interface CheckLinksResult {
  issues: (({ reason: 'file' } | { reason: 'anchor'; suggestion?: string } | { reason: 'note' } | { reason: 'ambiguous' }) | null)[];
}
/** Answer to `listNotes`: the notes a wiki link can point to. */
export interface ListNotesResult {
  notes: { name: string; path: string }[];
}
/** Asks for the headings of a note. Answered with `{ headings: string[] }`. */
export interface NoteHeadingsPayload {
  name: string;
}
export interface LinkedFile {
  /** Path relative to the document, already encoded for use inside a Markdown link. */
  path: string;
  isImage: boolean;
  name: string;
}

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'edit'; epoch: number; changes: TextChange[] }
  | { type: 'flushed'; reqId: number }
  | { type: 'focus'; focused: boolean }
  | { type: 'modeChanged'; mode: Mode }
  /** The user opened or closed the outline panel. */
  | { type: 'outlineChanged'; open: boolean }
  /** The user resized the outline panel by dragging its edge, or reset its width. */
  | { type: 'outlineResized'; width: number }
  | { type: 'stats'; words: number; chars: number; selWords: number }
  | { type: 'openLink'; href: string }
  | { type: 'openWikiLink'; target: string; heading: string }
  | { type: 'export'; action: ExportAction }
  | { type: 'request'; reqId: number; kind: RequestKind; payload?: unknown }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'selectionState'; reqId: number; text: string }
  | { type: 'copied'; reqId: number; result: RichCopyResult }
  | { type: 'clipboardState'; reqId: number; types: string[]; html: string; text: string; error?: string }
  | { type: 'imagePng'; reqId: number; width: number; height: number; bytes: number; error?: string }
  | { type: 'pasteableHtml'; reqId: number; html: string }
  | {
      type: 'debugState';
      reqId: number;
      text: string;
      mode: Mode;
      epoch: number;
      /** Zero-based line of the cursor. */
      cursorLine: number;
      /** Whether the outline panel is open, and whether `init` asked for it to start open. */
      outlineOpen: boolean;
      outlineAtInit: boolean;
      /** The outline panel's width, and the width `init` asked for (undefined for the default). */
      outlineWidth: number;
      outlineWidthAtInit: number | undefined;
      problems: string[];
      /** How many diagrams, formulas and wiki links are drawn on screen, and how many diagrams failed. */
      rendered: { diagrams: number; diagramErrors: number; math: number; wikiLinks: number };
      /** Reasons of the links currently underlined as broken, in document order. */
      brokenLinks: string[];
      /** The CSS the settings added: token colours and custom CSS. */
      settingsCss: string;
    };

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico'];

export function isImagePath(path: string): boolean {
  const m = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(path);
  return !!m && IMAGE_EXTENSIONS.includes(m[1].toLowerCase());
}

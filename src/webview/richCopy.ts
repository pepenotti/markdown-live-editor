// Putting formatted text and images on the clipboard. The extension host can only write
// plain text, so this is done here, in the page. Two ways, tried in this order:
//
// 1. The Clipboard API with a `ClipboardItem`: `text/html` and `text/plain` for text, or
//    `image/png` for an image. It needs the page to have the focus.
// 2. A copy command on a hidden selection, with a `copy` listener that fills in `text/html`
//    and `text/plain`. Older, but it also works where the API is not allowed. An image goes
//    this way as HTML with the picture inside.
import type { RichCopyResult } from '../shared/protocol';

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err)) || 'unknown error';

async function withApi(flavours: Record<string, Blob>): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') throw new Error('the Clipboard API is not available');
  await navigator.clipboard.write([new ClipboardItem(flavours)]);
}

const textFlavours = (html: string, text: string) => ({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) });

function withCommand(html: string, text: string): void {
  const holder = document.createElement('div');
  holder.contentEditable = 'true';
  holder.setAttribute('aria-hidden', 'true');
  holder.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;';
  holder.textContent = '.';
  let filled = false;
  const fill = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/html', html);
    event.clipboardData.setData('text/plain', text);
    // Nothing else on the page gets to put its own selection there instead.
    event.preventDefault();
    event.stopImmediatePropagation();
    filled = true;
  };
  document.body.append(holder);
  document.addEventListener('copy', fill, true);
  try {
    holder.focus();
    const range = document.createRange();
    range.selectNodeContents(holder);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const done = document.execCommand('copy');
    if (!done || !filled) throw new Error('the copy command was refused');
  } finally {
    document.removeEventListener('copy', fill, true);
    holder.remove();
  }
}

async function attempt(html: string, text: string, flavours: Record<string, Blob> = textFlavours(html, text)): Promise<RichCopyResult> {
  let first: string;
  try {
    await withApi(flavours);
    return { ok: true, how: 'api' };
  } catch (err) {
    first = reason(err);
  }
  try {
    withCommand(html, text);
    return { ok: true, how: 'command' };
  } catch (err) {
    return { ok: false, error: `${first}; ${reason(err)}` };
  }
}

/** Resolves once the page has the focus, or after `ms` without it. */
function focused(ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (document.hasFocus()) return resolve(true);
    const done = () => {
      window.removeEventListener('focus', done);
      clearTimeout(timer);
      resolve(document.hasFocus());
    };
    const timer = setTimeout(done, ms);
    window.addEventListener('focus', done);
  });
}

export const NO_FOCUS = 'the editor does not have the keyboard focus';

/**
 * Copies `html` as formatted text with `text` as its plain-text flavour. Says how, or why not.
 *
 * A page may only write to the clipboard while it has the focus. When a command was run
 * from elsewhere (the Command Palette, a menu), the focus is on its way back to the editor
 * at this moment, so `takeFocus` asks for it and one more attempt is made once it is here.
 */
export async function copyRich(html: string, text: string, takeFocus: () => void = () => {}): Promise<RichCopyResult> {
  try {
    html = await pasteableImages(html);
  } catch {
    // The pictures stay as they were; the copy itself still goes ahead.
  }
  return withFocus(() => attempt(html, text), takeFocus);
}

/** Runs `copy`, and once more after asking for the focus when the browser refused. */
async function withFocus(copy: () => Promise<RichCopyResult>, takeFocus: () => void): Promise<RichCopyResult> {
  let result = await copy();
  if (result.ok) return result;
  // `document.hasFocus()` can say yes while the browser still refuses: inside the nested
  // frames of a VS Code editor the two do not always agree. So ask for the focus either way.
  takeFocus();
  if (await focused(1500)) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    result = await copy();
  }
  if (result.ok) return result;
  return /not focused|refused/i.test(result.error) || !document.hasFocus() ? { ok: false, error: NO_FOCUS } : result;
}

/* ---------- images ---------- */

/** Formats that apps reading the clipboard take as they are. Any other picture is turned into a PNG first. */
const PASTEABLE = /^data:image\/(?:png|jpeg|gif)[;,]/i;
/** A drawing is turned into pixels at this many times its size, so it stays sharp when pasted. */
const DRAWING_SCALE = 2;
/** The longest side of a picture made from a drawing. */
const MAX_SIDE = 4096;

/** Draws a picture given as a data URI onto a canvas and returns it as a PNG. */
export async function toPng(src: string): Promise<{ blob: Blob; width: number; height: number }> {
  // The load event rather than `decode()`, which waits for the page to be drawn and so can
  // stall in a window that is not on screen.
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    const timer = setTimeout(() => reject(new Error('the image took too long to read')), 10000);
    image.onload = () => {
      clearTimeout(timer);
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(timer);
      reject(new Error('the image could not be read'));
    };
    image.src = src;
  });
  const drawing = /^data:image\/svg\+xml[;,]/i.test(src);
  let width = img.naturalWidth || 300;
  let height = img.naturalHeight || 150;
  let scale = drawing ? DRAWING_SCALE : 1;
  scale = Math.min(scale, MAX_SIDE / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('the image could not be drawn');
  context.drawImage(img, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('the image could not be converted');
  return { blob, width, height };
}

const asDataUri = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('the image could not be read'));
    reader.readAsDataURL(blob);
  });

/** Turns every embedded picture that apps may not take (SVG, WebP, AVIF…) into a PNG. */
export async function pasteableImages(html: string): Promise<string> {
  const found = [...html.matchAll(/<img\b[^>]*?\ssrc="(data:image\/[^"]+)"/gi)].map((m) => m[1]).filter((src) => !PASTEABLE.test(src));
  for (const src of new Set(found)) {
    try {
      const png = await asDataUri((await toPng(src.replace(/&amp;/g, '&'))).blob);
      html = html.split(`src="${src}"`).join(`src="${png}"`);
    } catch {
      // Left as it is: some apps still show it.
    }
  }
  return html;
}

/**
 * Copies a picture, given as a data URI, as an image. Apps that take pictures from the
 * clipboard read `image/png`; if that cannot be written, it goes as HTML with the picture inside.
 */
export async function copyImage(src: string, alt: string, takeFocus: () => void = () => {}): Promise<RichCopyResult> {
  let png: { blob: Blob; width: number; height: number };
  try {
    png = await toPng(src);
  } catch (err) {
    return { ok: false, error: reason(err) };
  }
  const html = `<img src="${await asDataUri(png.blob)}" width="${png.width}" height="${png.height}" alt="${alt.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">`;
  return withFocus(() => attempt(html, alt, { 'image/png': png.blob }), takeFocus);
}

/** What is on the clipboard, as far as this page may read it (for the tests). */
export async function readClipboard(): Promise<{ types: string[]; html: string; text: string; error?: string }> {
  try {
    const items = await navigator.clipboard.read();
    const types = items.flatMap((item) => [...item.types]);
    const get = async (type: string) => {
      const item = items.find((i) => i.types.includes(type));
      return item ? await (await item.getType(type)).text() : '';
    };
    return { types, html: await get('text/html'), text: await get('text/plain') };
  } catch (err) {
    return { types: [], html: '', text: '', error: reason(err) };
  }
}

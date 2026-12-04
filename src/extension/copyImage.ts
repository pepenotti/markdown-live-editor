// Copy Image, from VS Code's right-click menu on a picture in the editor (see `webview/context`
// in package.json and src/webview/imageMenu.ts). The page may not read the user's files or
// another site's pictures into a canvas, so the extension reads the picture and hands it over
// as a data URI; the page turns it into a PNG and puts it on the clipboard.
import * as vscode from 'vscode';
import { isLocalSource, MAX_IMAGE_BYTES } from '../shared/embed';
import { readImages } from './export';

/** What the page attaches to a picture for the menu. */
export interface ImageMenuContext {
  imageSrc?: unknown;
  imageAlt?: unknown;
}

async function fetchImage(url: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
  } catch {
    throw new Error('it could not be downloaded');
  }
  if (!response.ok) throw new Error(`the server answered ${response.status}`);
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) throw new Error('the link does not lead to an image');
  if (Number(response.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) throw new Error('it is larger than 10 MB');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('it is larger than 10 MB');
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
}

/** The picture an image source of `document` names, as a data URI. Throws with the reason it cannot be read. */
export async function imageDataUri(document: vscode.TextDocument, src: string): Promise<string> {
  const source = src.trim();
  if (/^data:image\//i.test(source)) return source;
  if (/^https?:\/\//i.test(source)) return fetchImage(source);
  if (!isLocalSource(source)) throw new Error('this kind of link cannot be copied');
  const { images } = await readImages(document, [source]);
  const uri = images.get(source);
  if (!uri) throw new Error('only image files up to 10 MB inside the folder of the document or the project can be copied');
  return uri;
}

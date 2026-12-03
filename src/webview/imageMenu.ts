// Pictures in the editor carry what VS Code's own right-click menu needs to offer Copy Image
// (see `webview/context` in package.json): the section the menu entry is shown for, and the
// image's source as written in the Markdown, which the extension reads the picture from.

export function markForImageMenu(el: HTMLElement, src: string, alt: string): void {
  if (!src) {
    delete el.dataset.vscodeContext;
    return;
  }
  el.dataset.vscodeContext = JSON.stringify({ webviewSection: 'image', preventDefaultContextMenuItems: true, imageSrc: src, imageAlt: alt });
}

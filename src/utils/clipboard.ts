/** Start the write in the click handler; WebKit must not lose user activation
 * while an IPC request prepares the text. Never read the existing clipboard. */
export function copyPromisedText(text: Promise<string>): Promise<void> {
  const item = new ClipboardItem({
    "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })),
  });
  return navigator.clipboard.write([item]);
}

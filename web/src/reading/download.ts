export function downloadText(text: string, filename: string, mime = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 90);
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

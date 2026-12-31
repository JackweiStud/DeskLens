(function exposeClipboard(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.DeskLensClipboard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createClipboard() {
  function dataUrlToBlob(dataUrl) {
    const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl || '');
    if (!match) throw new Error('Expected a base64 data URL');
    const binary = typeof atob === 'function' ? atob(match[2]) : Buffer.from(match[2], 'base64').toString('binary');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: match[1] });
  }

  async function blobToPngBlob(blob) {
    if (blob.type === 'image/png') return blob;
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
      throw new Error('PNG conversion requires a browser canvas');
    }
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    if (typeof bitmap.close === 'function') bitmap.close();
    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error('Failed to encode PNG'));
      }, 'image/png');
    });
    return pngBlob;
  }

  async function copyPngBlob(pngBlob, clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null) {
    if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItem === 'undefined') {
      const error = new Error('Clipboard API unavailable');
      error.code = 'clipboard_unavailable';
      throw error;
    }
    await clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
  }

  async function copyImageSource(source) {
    let blob;
    if (typeof source === 'string' && source.startsWith('data:')) {
      blob = dataUrlToBlob(source);
    } else if (source instanceof Blob) {
      blob = source;
    } else {
      const response = await fetch(source);
      if (!response.ok) {
        throw new Error(`Failed to fetch image (HTTP ${response.status})`);
      }
      blob = await response.blob();
    }
    const pngBlob = await blobToPngBlob(blob);
    await copyPngBlob(pngBlob);
    return pngBlob;
  }

  async function copyText(text, clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('Expected non-empty text to copy');
    }
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return text;
    }
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function' && document.body) {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      try {
        textarea.select();
        const ok = document.execCommand('copy');
        if (!ok) throw new Error('Clipboard copy command failed');
        return text;
      } finally {
        textarea.remove();
      }
    }
    const error = new Error('Clipboard API unavailable');
    error.code = 'clipboard_unavailable';
    throw error;
  }

  return {
    dataUrlToBlob,
    blobToPngBlob,
    copyPngBlob,
    copyImageSource,
    copyText,
  };
});

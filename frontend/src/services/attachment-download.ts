import { api } from './api';

// Hosted files stay behind the authenticated API. Legacy storage URLs
// pass through unchanged and never receive the application bearer.
export async function downloadAttachment(path: string, preview: boolean) {
  const response = await api.get<{
    url: string;
    expiresIn: number;
    transport?: 'application';
    previewSupported?: boolean;
  }>(path);
  if (response.transport === undefined) return response;
  if (response.transport !== 'application')
    throw new Error('Unsupported attachment download transport');
  if (preview && !response.previewSupported)
    throw new Error('This file is available for download only');
  const blob = await api.getBlob(response.url);
  if (preview && !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type))
    throw new Error('This file type cannot be previewed safely');
  const safe = preview ? blob : new Blob([blob], { type: 'application/octet-stream' });
  return { url: URL.createObjectURL(safe), expiresIn: 0 };
}

// A hosted download is an object URL owned by this tab. Give the browser
// time to consume it before releasing it. Provider URLs have their own TTL.
export function saveAttachmentDownload(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  try {
    link.click();
  } finally {
    if (url.startsWith('blob:')) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

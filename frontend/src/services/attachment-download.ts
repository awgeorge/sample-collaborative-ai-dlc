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

import { isUtf8 } from 'node:buffer';
// Reject common provider error bodies and mislabeled uploads before any
// preview or model read. A matching signature does not make a file trusted.
export function matchesType(bytes, type) {
  switch (type) {
    case 'image/png':
      return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg':
      return bytes.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp':
      return (
        bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
      );
    case 'application/pdf':
      return bytes.toString('latin1', 0, 5) === '%PDF-';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return bytes.subarray(0, 4).toString('hex') === '504b0304';
    default:
      return (
        (type.startsWith('text/') || type === 'image/svg+xml') &&
        isUtf8(bytes) &&
        !bytes.includes(0)
      );
  }
}

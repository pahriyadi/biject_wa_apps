const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const ALLOWED_SUBDIRS = new Set(['qris', 'products', 'proofs', 'branding']);
const MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

const MAX_BYTES = 3 * 1024 * 1024; // 3MB

function detectImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function saveBase64Image(dataUrl, subdir, prefix = 'img') {
  if (!ALLOWED_SUBDIRS.has(subdir)) {
    throw new Error('Direktori upload tidak valid.');
  }
  if (!dataUrl || typeof dataUrl !== 'string') {
    throw new Error('Data gambar kosong.');
  }

  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/);
  if (!match) {
    throw new Error('Format gambar harus PNG, JPEG, atau WebP.');
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > MAX_BYTES) {
    throw new Error('Ukuran gambar maksimal 3 MB.');
  }

  const realExt = detectImageSignature(buffer);
  if (!realExt) {
    throw new Error('File yang diunggah bukan gambar PNG, JPEG, atau WebP yang valid.');
  }

  const safePrefix = String(prefix || 'img').replace(/[^a-zA-Z0-9_-]/g, '');
  const fileName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${realExt}`;
  const fullPath = path.join(config.UPLOADS_DIR, subdir, fileName);
  fs.writeFileSync(fullPath, buffer);
  return `${subdir}/${fileName}`;
}

function saveImageBuffer(buffer, subdir, mime = 'image/jpeg', prefix = 'proof') {
  if (!ALLOWED_SUBDIRS.has(subdir)) {
    throw new Error('Direktori upload tidak valid.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Buffer gambar kosong.');
  }
  if (buffer.length > MAX_BYTES) {
    throw new Error('Ukuran gambar maksimal 3 MB.');
  }
  const realExt = detectImageSignature(buffer) || MIME_EXT[mime] || null;
  if (!realExt) {
    throw new Error('File gambar tidak didukung.');
  }
  const safePrefix = String(prefix || 'proof').replace(/[^a-zA-Z0-9_-]/g, '');
  const fileName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${realExt}`;
  const fullPath = path.join(config.UPLOADS_DIR, subdir, fileName);
  fs.writeFileSync(fullPath, buffer);
  return `${subdir}/${fileName}`;
}

function removeUploadedFile(relativePath) {
  if (!relativePath || typeof relativePath !== 'string') return;
  const uploadsRoot = path.resolve(config.UPLOADS_DIR) + path.sep;
  const fullPath = path.resolve(config.UPLOADS_DIR, relativePath);
  if (!fullPath.startsWith(uploadsRoot)) return;
  if (fs.existsSync(fullPath)) {
    try {
      fs.unlinkSync(fullPath);
    } catch {
      // Ignore cleanup failure
    }
  }
}

module.exports = {
  saveBase64Image,
  saveImageBuffer,
  removeUploadedFile,
};

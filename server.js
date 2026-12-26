'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

// Default 2 GB per file (set MAX_FILE_SIZE_MB=0 for unlimited)
const MAX_FILE_SIZE_MB =
  process.env.MAX_FILE_SIZE_MB !== undefined
    ? Number(process.env.MAX_FILE_SIZE_MB)
    : 2048;
const MAX_FILE_SIZE_BYTES =
  Number.isFinite(MAX_FILE_SIZE_MB) && MAX_FILE_SIZE_MB > 0
    ? Math.floor(MAX_FILE_SIZE_MB * 1024 * 1024)
    : 0;

// 10 MB max for single text clipboard entry
const MAX_TEXT_BYTES = 10 * 1024 * 1024;
// 16 MB max WebSocket frame payload from client
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// MIME maps
// ---------------------------------------------------------------------------
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

// Only safe raster images may be served inline for thumbnail/lightbox previews
const PREVIEW_IMAGE_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

const FILE_MIME = {
  ...PREVIEW_IMAGE_EXT,
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.apk': 'application/vnd.android.package-archive',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

// ---------------------------------------------------------------------------
// State & Persistence
// ---------------------------------------------------------------------------
let history = loadHistory();
let saveQueue = Promise.resolve();

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return [];
    const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.id === 'string' && typeof item.type === 'string');
  } catch (err) {
    console.error('[history] Failed to read history.json, starting fresh:', err.message);
    return [];
  }
}

function saveHistory() {
  const snapshot = JSON.stringify(history, null, 2);
  saveQueue = saveQueue
    .then(async () => {
      const tmp = `${HISTORY_FILE}.${process.pid}.${Date.now()}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, HISTORY_FILE);
    })
    .catch((err) => {
      console.error('[history] Failed to persist history.json:', err.message);
    });
  return saveQueue;
}

function removeFileIfExists(filePath) {
  return fs.promises.unlink(filePath).catch((err) => {
    if (err.code !== 'ENOENT') {
      console.error('[fs] Failed to remove file:', filePath, err.message);
    }
  });
}

// Clean up any leftover .part files from an interrupted upload on previous exit
try {
  for (const entry of fs.readdirSync(UPLOADS_DIR)) {
    if (entry.endsWith('.part')) {
      try {
        fs.unlinkSync(path.join(UPLOADS_DIR, entry));
      } catch (_) {}
    }
  }
} catch (_) {}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function getLocalUrls() {
  const interfaces = os.networkInterfaces();
  const urls = [];
  const preferred = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' && addr.family !== 4) continue;
      if (addr.internal) continue;
      const url = `http://${addr.address}:${PORT}`;
      const isVirtual = /docker|veth|br-|vmnet|vbox|wsl|hyper-v|loopback|tailscale/i.test(name);
      const entry = { name, ip: addr.address, url };
      if (!isVirtual && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(addr.address)) {
        preferred.push(entry);
      } else {
        urls.push(entry);
      }
    }
  }
  return [...preferred, ...urls];
}

function sanitizeDisplayName(name) {
  const raw = typeof name === 'string' ? name : 'file';
  const base = raw.split(/[\\/]/).pop() || 'file';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.slice(0, 240) || 'file';
}

function sanitizeStorageName(name) {
  const cleaned = sanitizeDisplayName(name)
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim();
  const trimmed = cleaned.slice(0, 120) || 'file';
  // Guard Windows reserved device names
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(trimmed)) {
    return `_${trimmed}`;
  }
  return trimmed;
}

function resolveInside(baseDir, candidate) {
  if (!candidate || typeof candidate !== 'string' || candidate.includes('\0')) return null;
  const resolved = path.resolve(baseDir, candidate);
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (resolved !== baseDir && !resolved.startsWith(baseWithSep)) return null;
  return resolved;
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return value;
  }
}

function encodeContentDispositionFilename(filename) {
  const safeAscii = filename
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_');
  const encodedUtf8 = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`;
}

function getPreviewMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  return PREVIEW_IMAGE_EXT[ext] || null;
}

function getFileMime(filename, fallback) {
  const ext = path.extname(filename).toLowerCase();
  if (FILE_MIME[ext]) return FILE_MIME[ext];
  if (typeof fallback === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(fallback)) {
    return fallback;
  }
  return 'application/octet-stream';
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (_) {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function makeTextItem(rawText, source) {
  const text = String(rawText);
  const bytes = Buffer.byteLength(text, 'utf8');
  return {
    id: crypto.randomUUID(),
    type: 'text',
    content: text,
    size: bytes,
    source: typeof source === 'string' ? source.slice(0, 40) : '',
    createdAt: Date.now(),
  };
}

function getServerInfo() {
  return {
    port: PORT,
    maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
    maxTextBytes: MAX_TEXT_BYTES,
    urls: getLocalUrls(),
    clients: wsClients.size,
  };
}

// ---------------------------------------------------------------------------
// Zero-dependency RFC 6455 WebSocket Server
// ---------------------------------------------------------------------------
const wsClients = new Set();

function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer);
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }

  return Buffer.concat([header, payload]);
}

function sendWs(client, eventObj) {
  if (!client || client.closed || client.socket.destroyed) return;
  try {
    const data = Buffer.from(JSON.stringify(eventObj), 'utf8');
    client.socket.write(encodeWsFrame(0x1, data));
  } catch (_) {
    closeWsClient(client);
  }
}

function broadcast(eventObj) {
  const data = Buffer.from(JSON.stringify(eventObj), 'utf8');
  const frame = encodeWsFrame(0x1, data);
  for (const client of wsClients) {
    if (client.closed || client.socket.destroyed) continue;
    try {
      client.socket.write(frame);
    } catch (_) {
      closeWsClient(client);
    }
  }
}

function broadcastPresence() {
  broadcast({ type: 'presence', clients: wsClients.size });
}

function closeWsClient(client, sendCloseFrame = false) {
  if (client.closed) return;
  client.closed = true;
  wsClients.delete(client);
  try {
    if (sendCloseFrame && !client.socket.destroyed) {
      client.socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
    } else if (!client.socket.destroyed) {
      client.socket.destroy();
    }
  } catch (_) {}
  broadcastPresence();
}

function handleWsUpgrade(req, socket, head) {
  const reqUrl = (req.url || '').split('?')[0];
  if (reqUrl !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(key.trim() + WS_GUID)
    .digest('base64');

  socket.setNoDelay(true);
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n')
  );

  const client = {
    socket,
    alive: true,
    closed: false,
    buffer: Buffer.alloc(0),
    fragOpcode: null,
    fragChunks: [],
    fragBytes: 0,
  };

  wsClients.add(client);

  // Send current snapshot immediately on connect
  sendWs(client, {
    type: 'init',
    items: history,
    server: getServerInfo(),
  });
  broadcastPresence();

  function processFrames() {
    while (!client.closed) {
      const buf = client.buffer;
      if (buf.length < 2) return;

      const byte0 = buf[0];
      const byte1 = buf[1];
      const fin = (byte0 & 0x80) !== 0;
      const rsv = byte0 & 0x70;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        closeWsClient(client, true);
        return;
      }

      // Per RFC 6455, client-to-server frames must be masked
      if (!masked) {
        closeWsClient(client, true);
        return;
      }

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const high = buf.readUInt32BE(2);
        const low = buf.readUInt32BE(6);
        if (high > 0 || low > MAX_WS_PAYLOAD_BYTES) {
          closeWsClient(client, true);
          return;
        }
        payloadLen = low;
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        closeWsClient(client, true);
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (buf.length < frameTotal) return;

      const maskKey = buf.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(payloadLen);
      const dataStart = offset + 4;
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = buf[dataStart + i] ^ maskKey[i & 3];
      }

      client.buffer = buf.subarray(frameTotal);
      client.alive = true;

      // Control frames
      if (opcode === 0x8) {
        closeWsClient(client, true);
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) {
          try {
            socket.write(encodeWsFrame(0xA, payload));
          } catch (_) {
            closeWsClient(client);
            return;
          }
        }
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      // Data frames (support fragmentation)
      if (opcode === 0x0) {
        if (client.fragOpcode === null) {
          closeWsClient(client, true);
          return;
        }
        client.fragBytes += payload.length;
        if (client.fragBytes > MAX_WS_PAYLOAD_BYTES) {
          closeWsClient(client, true);
          return;
        }
        client.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(client.fragChunks, client.fragBytes);
          const msgOpcode = client.fragOpcode;
          client.fragOpcode = null;
          client.fragChunks = [];
          client.fragBytes = 0;
          if (msgOpcode === 0x1) handleWsMessage(client, full.toString('utf8'));
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) handleWsMessage(client, payload.toString('utf8'));
        } else {
          client.fragOpcode = opcode;
          client.fragChunks = [payload];
          client.fragBytes = payload.length;
        }
      } else {
        closeWsClient(client, true);
        return;
      }
    }
  }

  socket.on('data', (chunk) => {
    if (client.closed) return;
    client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk]);
    processFrames();
  });

  socket.on('close', () => closeWsClient(client));
  socket.on('end', () => closeWsClient(client));
  socket.on('error', () => closeWsClient(client));

  if (head && head.length > 0) {
    client.buffer = Buffer.from(head);
    processFrames();
  }
}

function handleWsMessage(client, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch (_) {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ping') {
    sendWs(client, { type: 'pong', ts: Date.now() });
    return;
  }

  if (msg.type === 'text:create') {
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content.trim()) return;
    if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) {
      sendWs(client, { type: 'error', message: 'Text exceeds 10 MB limit.' });
      return;
    }
    const item = makeTextItem(content, msg.source);
    history.unshift(item);
    saveHistory();
    broadcast({ type: 'item:added', item });
    return;
  }

  if (msg.type === 'item:delete' && typeof msg.id === 'string') {
    deleteItemById(msg.id);
    return;
  }
}

// Keepalive ping every 25s so silently dropped phone sockets are cleaned up
const heartbeatTimer = setInterval(() => {
  for (const client of wsClients) {
    if (!client.alive) {
      closeWsClient(client);
      continue;
    }
    client.alive = false;
    try {
      client.socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
    } catch (_) {
      closeWsClient(client);
    }
  }
}, 25000);
heartbeatTimer.unref();

// ---------------------------------------------------------------------------
// Actions shared by HTTP + WS
// ---------------------------------------------------------------------------
function deleteItemById(id) {
  const index = history.findIndex((entry) => entry.id === id);
  if (index === -1) return null;
  const [removed] = history.splice(index, 1);
  saveHistory();
  if (removed.type === 'file' && removed.storedName) {
    const target = resolveInside(UPLOADS_DIR, removed.storedName);
    if (target) removeFileIfExists(target);
  }
  broadcast({ type: 'item:deleted', id: removed.id });
  return removed;
}

async function clearAllItems() {
  const toDelete = history
    .filter((entry) => entry.type === 'file' && entry.storedName)
    .map((entry) => resolveInside(UPLOADS_DIR, entry.storedName))
    .filter(Boolean);

  history = [];
  await saveHistory();
  await Promise.all(toDelete.map((filePath) => removeFileIfExists(filePath)));
  broadcast({ type: 'history:cleared' });
}

// ---------------------------------------------------------------------------
// HTTP Handlers
// ---------------------------------------------------------------------------
function handleUpload(req, res) {
  const rawHeaderName = req.headers['x-filename'];
  const decodedName = rawHeaderName ? safeDecodeURIComponent(String(rawHeaderName)) : 'file';
  const originalName = sanitizeDisplayName(decodedName);
  const safeBase = sanitizeStorageName(originalName);
  const mimeHeader = req.headers['x-mime-type']
    ? safeDecodeURIComponent(String(req.headers['x-mime-type']))
    : '';
  const sourceHeader = req.headers['x-source']
    ? safeDecodeURIComponent(String(req.headers['x-source']))
    : '';

  const declaredLength = req.headers['content-length']
    ? parseInt(req.headers['content-length'], 10)
    : 0;
  if (MAX_FILE_SIZE_BYTES > 0 && declaredLength > MAX_FILE_SIZE_BYTES) {
    res.writeHead(413, {
      'Content-Type': 'application/json; charset=utf-8',
      Connection: 'close',
    });
    res.end(JSON.stringify({ error: `File exceeds ${MAX_FILE_SIZE_MB} MB limit.` }));
    req.resume();
    return;
  }

  const id = crypto.randomUUID();
  const storedName = `${id}-${safeBase}`;
  const finalPath = resolveInside(UPLOADS_DIR, storedName);
  if (!finalPath) {
    sendJson(res, 400, { error: 'Invalid filename.' });
    req.resume();
    return;
  }
  const partPath = `${finalPath}.part`;
  const writeStream = fs.createWriteStream(partPath);

  let received = 0;
  let aborted = false;
  let finalized = false;

  const failUpload = (statusCode, message) => {
    if (aborted || finalized) return;
    aborted = true;
    writeStream.destroy();
    removeFileIfExists(partPath);
    if (!res.headersSent) {
      sendJson(res, statusCode, { error: message });
    } else {
      res.destroy();
    }
  };

  req.on('aborted', () => failUpload(499, 'Upload cancelled.'));
  req.on('close', () => {
    if (!finalized && !aborted && !req.complete) {
      failUpload(499, 'Upload interrupted.');
    }
  });
  req.on('error', (err) => failUpload(500, err.message || 'Upload stream error.'));
  writeStream.on('error', (err) => failUpload(500, err.message || 'Disk write error.'));

  req.on('data', (chunk) => {
    if (aborted) return;
    received += chunk.length;
    if (MAX_FILE_SIZE_BYTES > 0 && received > MAX_FILE_SIZE_BYTES) {
      failUpload(413, `File exceeds ${MAX_FILE_SIZE_MB} MB limit.`);
      req.destroy();
      return;
    }
    if (!writeStream.write(chunk)) {
      req.pause();
      writeStream.once('drain', () => {
        if (!aborted) req.resume();
      });
    }
  });

  req.on('end', () => {
    if (aborted) return;
    if (received === 0) {
      failUpload(400, 'File is empty.');
      return;
    }
    writeStream.end();
  });

  writeStream.on('finish', async () => {
    if (aborted || finalized) return;
    finalized = true;
    try {
      await fs.promises.rename(partPath, finalPath);
      const item = {
        id,
        type: 'file',
        name: originalName,
        storedName,
        mime: getFileMime(originalName, mimeHeader),
        previewable: Boolean(getPreviewMime(originalName)),
        size: received,
        source: sourceHeader.slice(0, 40),
        createdAt: Date.now(),
      };
      history.unshift(item);
      await saveHistory();
      broadcast({ type: 'item:added', item });
      sendJson(res, 201, { item });
    } catch (err) {
      removeFileIfExists(partPath);
      removeFileIfExists(finalPath);
      sendJson(res, 500, { error: 'Failed to finalize uploaded file.' });
    }
  });
}

function serveUploadedFile(req, res, id, mode) {
  const item = history.find((entry) => entry.id === id && entry.type === 'file');
  if (!item) {
    sendJson(res, 404, { error: 'File not found.' });
    return;
  }

  const filePath = resolveInside(UPLOADS_DIR, item.storedName);
  if (!filePath) {
    sendJson(res, 400, { error: 'Invalid file reference.' });
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { error: 'File no longer exists on disk.' });
      return;
    }

    const totalSize = stat.size;
    const isPreview = mode === 'raw';
    const contentType = isPreview
      ? getPreviewMime(item.name)
      : item.mime || getFileMime(item.name);

    if (isPreview && !contentType) {
      sendJson(res, 415, { error: 'Preview not available for this file type.' });
      return;
    }

    const baseHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': isPreview ? 'private, max-age=86400, immutable' : 'no-store',
    };

    if (!isPreview) {
      baseHeaders['Content-Disposition'] = encodeContentDispositionFilename(item.name);
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }

      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : totalSize - 1;

      if (!match[1] && match[2]) {
        const suffix = parseInt(match[2], 10);
        start = Math.max(totalSize - suffix, 0);
        end = totalSize - 1;
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }

      end = Math.min(end, totalSize - 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': end - start + 1,
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': totalSize,
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const relPath = safeDecodeURIComponent(requested).replace(/^\/+/, '');
  const filePath = resolveInside(PUBLIC_DIR, relPath);

  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = STATIC_MIME[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', 'http://localhost');
  const pathname = parsedUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    // Health / metadata
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, ...getServerInfo(), items: history.length });
      return;
    }

    // List history
    if (pathname === '/api/items' && method === 'GET') {
      sendJson(res, 200, { items: history, server: getServerInfo() });
      return;
    }

    // Create text note
    if (pathname === '/api/text' && method === 'POST') {
      const body = await readJsonBody(req, MAX_TEXT_BYTES + 4096);
      const content = typeof body.content === 'string' ? body.content : '';
      if (!content.trim()) {
        sendJson(res, 400, { error: 'Text cannot be empty.' });
        return;
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) {
        sendJson(res, 413, { error: 'Text exceeds 10 MB limit.' });
        return;
      }
      const item = makeTextItem(content, body.source);
      history.unshift(item);
      await saveHistory();
      broadcast({ type: 'item:added', item });
      sendJson(res, 201, { item });
      return;
    }

    // Stream file upload
    if (pathname === '/api/upload' && method === 'POST') {
      handleUpload(req, res);
      return;
    }

    // File download / safe raster preview
    const fileMatch = /^\/api\/files\/([a-zA-Z0-9-]+)\/(download|raw)$/.exec(pathname);
    if (fileMatch && (method === 'GET' || method === 'HEAD')) {
      serveUploadedFile(req, res, fileMatch[1], fileMatch[2]);
      return;
    }

    // Delete single item
    const itemMatch = /^\/api\/items\/([a-zA-Z0-9-]+)$/.exec(pathname);
    if (itemMatch && method === 'DELETE') {
      const removed = deleteItemById(itemMatch[1]);
      if (!removed) {
        sendJson(res, 404, { error: 'Item not found.' });
        return;
      }
      sendJson(res, 200, { ok: true, id: removed.id });
      return;
    }

    // Clear all items
    if (pathname === '/api/items' && method === 'DELETE') {
      await clearAllItems();
      sendJson(res, 200, { ok: true });
      return;
    }

    // Static assets
    if (method === 'GET' || method === 'HEAD') {
      serveStatic(req, res, pathname);
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    const status = err.statusCode || 500;
    console.error('[http]', method, pathname, err.message);
    if (!res.headersSent) {
      sendJson(res, status, { error: err.message || 'Internal server error.' });
    } else {
      res.destroy();
    }
  }
});

// Allow long uploads over slow Wi-Fi without premature Node timeouts
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.on('upgrade', handleWsUpgrade);

server.listen(PORT, HOST, () => {
  const localUrls = getLocalUrls();
  console.log('');
  console.log('  Drop — Personal Clipboard & File Transfer');
  console.log('  -----------------------------------------');
  console.log(`  Local:   http://localhost:${PORT}`);
  if (localUrls.length > 0) {
    for (const entry of localUrls) {
      console.log(`  Network: ${entry.url}  (${entry.name})`);
    }
  } else {
    console.log(`  Network: http://<your-ip>:${PORT}`);
  }
  const maxLabel = MAX_FILE_SIZE_BYTES > 0 ? `${MAX_FILE_SIZE_MB} MB` : 'Unlimited';
  console.log(`  Uploads: ${UPLOADS_DIR}  (max ${maxLabel} / file)`);
  console.log('');
});

function shutdown() {
  clearInterval(heartbeatTimer);
  for (const client of wsClients) {
    closeWsClient(client, true);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

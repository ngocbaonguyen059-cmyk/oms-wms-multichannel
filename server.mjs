import { createServer, request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)));
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };
const port = Number(process.env.PORT || 5173);
const host = process.env.HOST || '127.0.0.1';

function proxyToBackend(req, res) {
  const headers = { ...req.headers, host: '127.0.0.1:8000' };
  delete headers.connection;
  const upstream = httpRequest({ hostname: '127.0.0.1', port: 8000, method: req.method, path: req.url, headers }, backend => {
    res.writeHead(backend.statusCode || 502, backend.statusMessage, backend.headers);
    backend.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) return res.destroy();
    const body = JSON.stringify({ code: 'BACKEND_OFFLINE', message: 'The OMS-WMS backend is not running. Start it with Launch Backend.cmd.' });
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  });
  req.pipe(upstream);
}

createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (pathname === '/__oms-proxy-version') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('oms-wms-backend-proxy-v1');
      return;
    }
    if (pathname.startsWith('/api/v1/') || pathname === '/healthz' || pathname.startsWith('/admin/') || pathname.startsWith('/static/')) return proxyToBackend(req, res);
    const staticPath = pathname === '/' ? '/index.html' : pathname === '/staff' || pathname === '/staff/' ? '/staff/index.html' : pathname === '/warehouse-editor' || pathname === '/warehouse-editor/' ? '/warehouse-editor/index.html' : pathname;
    const file = path.resolve(root, '.' + staticPath);
    if (!file.startsWith(root + path.sep) || pathname.split('/').some(part => part.startsWith('.')) || !['.html', '.css', '.js', '.svg'].includes(path.extname(file))) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': `${types[path.extname(file)] || 'text/plain'}; charset=utf-8`, 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}).listen(port, host, () => {
  console.log(`OMS-WMS ready at http://127.0.0.1:${port}`);
  if (host === '0.0.0.0' || host === '::') {
    const lanUrls = [];
    for (const entries of Object.values(networkInterfaces())) {
      for (const info of entries || []) {
        if (info.family === 'IPv4' && !info.internal) lanUrls.push(`http://${info.address}:${port}`);
      }
    }
    if (lanUrls.length) console.log(`LAN access: ${lanUrls.join('  |  ')}`);
  }
});

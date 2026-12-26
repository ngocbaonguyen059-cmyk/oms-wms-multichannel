import { spawn, spawnSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const backend = path.join(root, 'backend');
const python = path.resolve(root, '..', '.venv', 'Scripts', 'python.exe');
const backendUrl = 'http://127.0.0.1:8000';

async function healthy(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return false;
    if (url.endsWith('/healthz')) return (await response.json()).status === 'ok';
    return (await response.text()).includes('<title>OMS-WMS');
  } catch { return false; }
}

async function proxyReady(url) {
  try {
    const response = await fetch(url + '/__oms-proxy-version', { signal: AbortSignal.timeout(800), cache: 'no-store' });
    return response.ok && (await response.text()) === 'oms-wms-backend-proxy-v1';
  } catch { return false; }
}

function prepareDatabase() {
  for (const args of [['manage.py', 'migrate', '--noinput'], ['manage.py', 'seed_workspace']]) {
    const result = spawnSync(python, args, { cwd: backend, encoding: 'utf8', windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(result.stderr || result.stdout || 'The OMS-WMS database could not be prepared.');
  }
  const admin = spawnSync(python, ['manage.py', 'shell', '-c', "from django.contrib.auth import get_user_model; raise SystemExit(0 if get_user_model().objects.filter(is_superuser=True, is_active=True).exists() else 5)"], { cwd: backend, encoding: 'utf8', windowsHide: true });
  if (admin.error || admin.status !== 0) throw new Error('No administrator account exists yet. Open Launch Backend.cmd once to create the first administrator, then launch OMS-WMS again.');
}

async function ensureBackend() {
  const healthUrl = backendUrl + '/healthz';
  if (!await healthy(healthUrl)) {
    try { await access(python); } catch { throw new Error('The existing project .venv Python was not found. Keep the current virtual environment in the project folder.'); }
    prepareDatabase();
    spawn(python, ['manage.py', 'runserver', '127.0.0.1:8000', '--noreload'], { cwd: backend, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await healthy(healthUrl)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('The OMS-WMS backend did not start on port 8000. Try Launch Backend.cmd for startup details.');
}

await ensureBackend();
let appUrl = '';
for (const port of [5173, 5174, 5175, 5176, 5177]) {
  const candidate = `http://127.0.0.1:${port}`;
  if (await proxyReady(candidate)) { appUrl = candidate; break; }
  if (await healthy(candidate)) continue;
  spawn(process.execPath, [path.join(root, 'server.mjs')], { cwd: root, env: { ...process.env, PORT: String(port), HOST: process.env.HOST || '0.0.0.0' }, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await proxyReady(candidate)) { appUrl = candidate; break; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (appUrl) break;
}
if (!appUrl) throw new Error('The OMS-WMS web interface could not start. Close any old OMS-WMS window and try again.');
const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
spawn(command, [appUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();

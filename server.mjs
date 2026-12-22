import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const SUPPORTED_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg', '.avif',
  '.tga', '.dds', '.tif', '.tiff', '.hdr', '.psd'
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.tga': 'application/octet-stream',
  '.dds': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.psd': 'application/octet-stream'
};

// Parse CLI arguments
const args = process.argv.slice(2);
let initialTarget = '';
let requestedPort = 0;
let autoExit = false;
let lockFile = '';
let parentPid = 0;

for (const arg of args) {
  if (arg.startsWith('--target=')) {
    initialTarget = arg.slice('--target='.length).replace(/^"|"$/g, '');
  } else if (arg.startsWith('--port=')) {
    requestedPort = Number(arg.slice('--port='.length)) || 0;
  } else if (arg === '--auto-exit') {
    autoExit = true;
  } else if (arg.startsWith('--lockfile=')) {
    lockFile = arg.slice('--lockfile='.length);
  } else if (arg.startsWith('--parent-pid=')) {
    parentPid = Number(arg.slice('--parent-pid='.length)) || 0;
  } else if (!arg.startsWith('--') && !initialTarget) {
    initialTarget = arg;
  }
}

let currentState = {
  dir: '',
  file: ''
};

async function resolveTarget(targetPath) {
  if (!targetPath) return { dir: '', file: '' };
  try {
    const abs = path.resolve(targetPath);
    const stat = await fs.stat(abs);
    if (stat.isDirectory()) {
      return { dir: abs, file: '' };
    }
    if (stat.isFile()) {
      return { dir: path.dirname(abs), file: abs };
    }
  } catch {
    // Ignore missing path
  }
  return { dir: '', file: '' };
}

currentState = await resolveTarget(initialTarget);

const sseClients = new Set();
let hasHadClient = false;
let shutdownTimer = null;

function scheduleShutdownCheck() {
  if (!autoExit) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  if (hasHadClient && sseClients.size === 0) {
    shutdownTimer = setTimeout(() => {
      if (sseClients.size === 0) {
        cleanupLockFile();
        process.exit(0);
      }
    }, 3500);
  }
}

function broadcastEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function cleanupLockFile() {
  if (lockFile) {
    try {
      fsSync.unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
      { windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `PowerShell exited with ${code}`));
    });
  });
}

const staticCache = new Map();

async function getStaticAsset(fullPublicPath) {
  const cached = staticCache.get(fullPublicPath);
  if (cached) return cached;
  const stat = await fs.stat(fullPublicPath).catch(() => null);
  if (!stat || !stat.isFile()) return null;
  const buf = await fs.readFile(fullPublicPath);
  const ext = path.extname(fullPublicPath).toLowerCase();
  const asset = {
    buf,
    contentType: MIME_TYPES[ext] || 'application/octet-stream'
  };
  staticCache.set(fullPublicPath, asset);
  return asset;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '$recycle.bin', 'system volume information']);
const MAX_RECURSIVE_IMAGES = 5000;
const MAX_RECURSIVE_DEPTH = 10;

async function listImagesInDir(dirPath, recursive = false) {
  const absDir = path.resolve(dirPath);
  const candidates = [];

  async function scanDir(currentDir, depth) {
    if (candidates.length >= MAX_RECURSIVE_IMAGES) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    const subDirs = [];
    for (const entry of entries) {
      if (candidates.length >= MAX_RECURSIVE_IMAGES) break;
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        const fullPath = path.join(currentDir, entry.name);
        const relPath = recursive ? path.relative(absDir, fullPath) : entry.name;
        candidates.push({ name: entry.name, relPath, ext, fullPath });
      } else if (recursive && entry.isDirectory() && depth < MAX_RECURSIVE_DEPTH) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase()) && !entry.name.startsWith('.')) {
          subDirs.push(path.join(currentDir, entry.name));
        }
      }
    }
    if (recursive && subDirs.length > 0 && candidates.length < MAX_RECURSIVE_IMAGES) {
      for (const sub of subDirs) {
        if (candidates.length >= MAX_RECURSIVE_IMAGES) break;
        await scanDir(sub, depth + 1);
      }
    }
  }

  await scanDir(absDir, 0);

  const results = await Promise.all(candidates.map(async ({ name, relPath, ext, fullPath }) => {
    try {
      const stat = await fs.stat(fullPath);
      return {
        name,
        relPath,
        path: fullPath,
        ext: ext.slice(1).toUpperCase(),
        size: stat.size,
        mtime: stat.mtimeMs
      };
    } catch {
      return null;
    }
  }));

  const files = results.filter(Boolean);
  files.sort((a, b) => (a.relPath || a.name).localeCompare(b.relPath || b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { dir: absDir, files };
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    // API routes
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write('event: ready\ndata: {}\n\n');
      sseClients.add(res);
      hasHadClient = true;
      if (shutdownTimer) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
      }
      req.on('close', () => {
        sseClients.delete(res);
        scheduleShutdownCheck();
      });
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      const targetParam = reqUrl.searchParams.get('target');
      if (targetParam) {
        currentState = await resolveTarget(targetParam);
      }
      return sendJson(res, 200, currentState);
    }

    if (pathname === '/api/open' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const nextState = await resolveTarget(body.path || '');
      if (nextState.dir || nextState.file) {
        currentState = nextState;
        broadcastEvent('open', currentState);
      } else if (body.focus) {
        broadcastEvent('focus', {});
      }
      return sendJson(res, 200, { ok: true, state: currentState });
    }

    if (pathname === '/api/list' && req.method === 'GET') {
      const dir = reqUrl.searchParams.get('dir') || currentState.dir;
      if (!dir) return sendJson(res, 200, { dir: '', files: [] });
      const recursive = reqUrl.searchParams.get('recursive') === '1';
      const result = await listImagesInDir(dir, recursive);
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/file' && req.method === 'GET') {
      const filePath = reqUrl.searchParams.get('path');
      if (!filePath) {
        res.writeHead(400);
        return res.end('Missing path');
      }
      const abs = path.resolve(filePath);
      const ext = path.extname(abs).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        res.writeHead(403);
        return res.end('Unsupported file extension');
      }
      const stat = await fs.stat(abs);
      if (!stat.isFile()) {
        res.writeHead(404);
        return res.end('Not a file');
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store'
      });
      fsSync.createReadStream(abs, { highWaterMark: 256 * 1024 }).pipe(res);
      return;
    }

    if (pathname === '/api/dialog/open-file' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const initialDir = body.initialDir && fsSync.existsSync(body.initialDir)
        ? body.initialDir
        : path.join(os.homedir(), 'Pictures');
      const filter = '支持的图片格式|*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.ico;*.svg;*.avif;*.tga;*.dds;*.tif;*.tiff;*.hdr;*.psd|所有文件|*.*';
      const ps = `
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.OpenFileDialog
        $dlg.Title = '打开图片'
        $dlg.InitialDirectory = '${initialDir.replace(/'/g, "''")}'
        $dlg.Filter = '${filter}'
        $dlg.Multiselect = $false
        $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }
        if ($dlg.ShowDialog($owner) -eq 'OK') {
          Write-Output $dlg.FileName
        }
        $owner.Dispose()
      `;
      const selected = await runPowerShell(ps);
      if (selected) {
        currentState = await resolveTarget(selected);
      }
      return sendJson(res, 200, { path: selected || '', state: currentState });
    }

    if (pathname === '/api/dialog/open-folder' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const initialDir = body.initialDir && fsSync.existsSync(body.initialDir)
        ? body.initialDir
        : process.cwd();
      const ps = `
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        Add-Type -AssemblyName System.Windows.Forms
        $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
        $dlg.Description = '选择包含图片的文件夹'
        $dlg.SelectedPath = '${initialDir.replace(/'/g, "''")}'
        $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0 }
        if ($dlg.ShowDialog($owner) -eq 'OK') {
          Write-Output $dlg.SelectedPath
        }
        $owner.Dispose()
      `;
      const selected = await runPowerShell(ps);
      if (selected) {
        currentState = await resolveTarget(selected);
      }
      return sendJson(res, 200, { path: selected || '', state: currentState });
    }

    if (pathname === '/api/copy-file' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const abs = path.resolve(body.path);
      const ext = path.extname(abs).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        return sendJson(res, 403, { error: 'Unsupported file type' });
      }
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) {
        return sendJson(res, 404, { error: 'File not found' });
      }
      const ps = `
        Add-Type -AssemblyName System.Windows.Forms
        $sc = New-Object System.Collections.Specialized.StringCollection
        [void]$sc.Add('${abs.replace(/'/g, "''")}')
        for ($i = 0; $i -lt 4; $i++) {
          try {
            [System.Windows.Forms.Clipboard]::SetFileDropList($sc)
            break
          } catch {
            Start-Sleep -Milliseconds 25
          }
        }
      `;
      await runPowerShell(ps);
      return sendJson(res, 200, { ok: true, path: abs });
    }

    if (pathname === '/api/reveal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const abs = path.resolve(body.path);
      spawn('explorer.exe', [`/select,${abs}`], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const abs = path.resolve(body.path);
      const ext = path.extname(abs).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        return sendJson(res, 403, { error: 'Unsupported file type' });
      }
      const ps = `
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${abs.replace(/'/g, "''")}', 'OnlyErrorDialogs', 'SendToRecycleBin')
      `;
      await runPowerShell(ps);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/bye' && req.method === 'POST') {
      scheduleShutdownCheck();
      return sendJson(res, 200, { ok: true });
    }

    // Serve static files from public/ (cached in RAM)
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const fullPublicPath = path.join(PUBLIC_DIR, safePath);
    if (!fullPublicPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    const asset = await getStaticAsset(fullPublicPath);
    if (!asset) {
      res.writeHead(404);
      return res.end('Not Found');
    }

    res.writeHead(200, {
      'Content-Type': asset.contentType,
      'Content-Length': asset.buf.length,
      'Cache-Control': 'public, max-age=300'
    });
    res.end(asset.buf);
  } catch (err) {
    sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
  }
});

server.listen(requestedPort, '127.0.0.1', () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  if (lockFile) {
    try {
      fsSync.writeFileSync(lockFile, JSON.stringify({ port, pid: process.pid, uiPid: parentPid }), 'utf8');
    } catch {
      // ignore
    }
  }
  if (parentPid > 0) {
    setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        cleanupLockFile();
        process.exit(0);
      }
    }, 2000).unref();
  }
  console.log(`LISTENING http://127.0.0.1:${port}`);
});

process.on('SIGINT', () => {
  cleanupLockFile();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupLockFile();
  process.exit(0);
});

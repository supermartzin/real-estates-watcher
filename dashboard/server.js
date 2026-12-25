import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createBasicAuth } from './lib/auth.js';
import { StatsStore } from './lib/stats-store.js';
import { ProcessManager } from './lib/process-manager.js';
import { readAdsForInstance } from './lib/ads-reader.js';
import { parseExplicitConfigEntries } from './lib/external-scanner.js';
import { serializeIniConfig } from './lib/config-parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readBinaryBody(req, maxBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`Uploaded file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(reqPath, res) {
  const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${cleanPath}`);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

export function createDashboardApp(options = {}) {
  const watcherCwd = path.resolve(options.watcherCwd ?? process.env.WATCHER_CWD ?? '/app');
  const instancesDir = path.resolve(options.instancesDir ?? process.env.INSTANCES_DIR ?? path.join(watcherCwd, 'instances'));
  const dataDir = path.resolve(options.dataDir ?? process.env.DASHBOARD_DATA_DIR ?? path.join(watcherCwd, 'dashboard-data'));
  const watcherBin = options.watcherBin ?? process.env.WATCHER_BIN ?? path.join(watcherCwd, 'RealEstatesWatcher.UI.Console');
  const watcherArgsPrefix = options.watcherArgsPrefix ?? (process.env.WATCHER_ARGS_PREFIX ? process.env.WATCHER_ARGS_PREFIX.split(' ').filter(Boolean) : []);
  const explicitConfigs = options.explicitConfigs ?? parseExplicitConfigEntries(options.argv ?? [], process.env.INSTANCE_CONFIGS ?? '');
  const externalScanIntervalMs = options.externalScanIntervalMs ?? Number.parseInt(process.env.EXTERNAL_SCAN_INTERVAL_MS ?? '10000', 10);

  const auth = createBasicAuth({
    username: options.authUser ?? process.env.DASHBOARD_USER ?? '',
    password: options.authPassword ?? process.env.DASHBOARD_PASSWORD ?? ''
  });

  const statsStore = new StatsStore(dataDir);
  const processManager = new ProcessManager({
    instancesDir,
    explicitConfigs,
    watcherBin,
    watcherArgsPrefix,
    watcherCwd,
    statsStore,
    externalScanner: options.externalScanner,
    gracefulStopMs: options.gracefulStopMs,
    forceKillMs: options.forceKillMs
  });

  processManager.reloadConfigs();

  let externalScanTimer = null;
  if (externalScanIntervalMs > 0) {
    externalScanTimer = setInterval(() => {
      processManager.scanExternal().catch(() => {});
    }, externalScanIntervalMs);
    externalScanTimer.unref();
  }

  const sseClients = new Set();

  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  processManager.on('status', (snapshot) => broadcastSse('status', snapshot));
  processManager.on('run', (payload) => broadcastSse('run', payload));
  processManager.on('log', (payload) => broadcastSse('log', payload));
  processManager.on('instances-updated', (list) => broadcastSse('instances-updated', list));

  const heartbeatInterval = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000);
  heartbeatInterval.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      // Health endpoint (optional: keep behind auth? Keeping health unauthenticated is useful for Docker healthchecks)
      if (method === 'GET' && pathname === '/api/health') {
        const list = processManager.listInstances();
        return sendJson(res, 200, {
          ok: true,
          authEnabled: auth.enabled,
          instancesCount: list.length,
          runningCount: list.filter((i) => i.status === 'running' || i.status === 'starting').length
        });
      }

      if (!auth.authenticate(req, res)) {
        return;
      }

      // SSE stream
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ instances: processManager.listInstances() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // Instances collection endpoints
      if (method === 'GET' && pathname === '/api/instances') {
        return sendJson(res, 200, { instances: processManager.listInstances() });
      }
      if (method === 'POST' && pathname === '/api/instances') {
        const body = await readJsonBody(req);
        try {
          let instance;
          if (body.mode === 'create') {
            instance = processManager.createInstance({ name: body.name });
          } else if (body.mode === 'import') {
            instance = processManager.createInstance({
              name: body.name,
              iniContent: typeof body.iniContent === 'string' ? body.iniContent : ''
            });
          } else {
            instance = processManager.registerInstance({
              name: body.name,
              configPath: body.configPath
            });
          }
          return sendJson(res, 201, { instance });
        } catch (err) {
          const isReadOnly = err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM';
          const statusCode = isReadOnly ? 403 : 400;
          const message = isReadOnly
            ? `Instances directory is not writable (${err.code}). Ensure it is mounted read-write and writable by the container user.`
            : err.message;
          return sendJson(res, statusCode, { error: message });
        }
      }
      if (method === 'POST' && pathname === '/api/instances/reload') {
        processManager.reloadConfigs();
        const instances = await processManager.scanExternal();
        return sendJson(res, 200, { instances });
      }
      if (method === 'POST' && pathname === '/api/instances/start-all') {
        return sendJson(res, 200, { instances: processManager.startAll() });
      }
      if (method === 'POST' && pathname === '/api/instances/stop-all') {
        const instances = await processManager.stopAll();
        return sendJson(res, 200, { instances });
      }

      // Unregister a manually added instance: DELETE /api/instances/:id
      const deleteInstanceMatch = /^\/api\/instances\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && deleteInstanceMatch) {
        const id = decodeURIComponent(deleteInstanceMatch[1]);
        try {
          const instances = await processManager.unregisterInstance(id);
          return sendJson(res, 200, { instances });
        } catch (err) {
          const status = err.message.includes('not found') ? 404 : 400;
          return sendJson(res, status, { error: err.message });
        }
      }

      // Per-instance endpoints: /api/instances/:id/:action
      const instanceMatch = /^\/api\/instances\/([^/]+)\/([a-z-]+)$/.exec(pathname);
      if (instanceMatch) {
        const id = decodeURIComponent(instanceMatch[1]);
        const action = instanceMatch[2];
        const entry = processManager.getInstance(id);
        if (!entry) {
          return sendJson(res, 404, { error: `Instance '${id}' not found.` });
        }

        if (method === 'POST' && action === 'start') {
          return sendJson(res, 200, { instance: processManager.start(id) });
        }
        if (method === 'POST' && action === 'stop') {
          const instance = await processManager.stop(id);
          return sendJson(res, 200, { instance });
        }
        if (method === 'POST' && action === 'restart') {
          const instance = await processManager.restart(id);
          return sendJson(res, 200, { instance });
        }
        if (method === 'POST' && action === 'adopt') {
          const instance = await processManager.adoptExternal(id);
          return sendJson(res, 200, { instance });
        }
        if (method === 'GET' && action === 'config') {
          return sendJson(res, 200, {
            id,
            configPath: entry.configPath,
            configError: entry.configError,
            config: processManager.getRedactedConfig(id)
          });
        }
        if (method === 'GET' && action === 'config-export') {
          const redacted = processManager.getRedactedConfig(id);
          if (!redacted) {
            return sendJson(res, 404, { error: `Configuration for '${id}' is not available.` });
          }
          try {
            let ini = serializeIniConfig({ ...redacted, email: { ...redacted.email, clearPassword: true } });
            if (redacted.email?.hasPassword) {
              ini = ini.replace(
                /^password=$/m,
                '; Password omitted on export for security — fill in before deploying.\npassword='
              );
            }
            const safeFilename = `config-${id.replace(/[^a-zA-Z0-9._-]+/g, '_')}.ini`;
            res.writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Disposition': `attachment; filename="${safeFilename}"`,
              'Cache-Control': 'no-store'
            });
            res.end(ini);
            return;
          } catch (err) {
            return sendJson(res, 500, { error: `Failed to export config: ${err.message}` });
          }
        }
        if (method === 'PUT' && action === 'config') {
          const body = await readJsonBody(req);
          try {
            const updated = processManager.updateConfig(id, body);
            let instance = processManager.getInstanceSnapshot(id);
            if (url.searchParams.get('restart') === 'true' && (instance.status === 'running' || instance.status === 'starting')) {
              instance = await processManager.restart(id);
            }
            return sendJson(res, 200, { config: updated, instance });
          } catch (err) {
            const isReadOnly = err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM';
            const statusCode = isReadOnly ? 403 : 400;
            const message = isReadOnly
              ? `Config file is not writable (${err.code}). Ensure the instances volume is mounted read-write.`
              : err.message;
            return sendJson(res, statusCode, { error: message });
          }
        }
        if (method === 'GET' && action === 'stats') {
          const limit = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 50));
          return sendJson(res, 200, statsStore.getSummary(id, limit));
        }
        if (method === 'DELETE' && action === 'stats') {
          statsStore.clearRuns(id);
          return sendJson(res, 200, { cleared: true });
        }
        if (method === 'GET' && action === 'ads') {
          const query = Object.fromEntries(url.searchParams.entries());
          const result = readAdsForInstance(entry.config, watcherCwd, query);
          return sendJson(res, 200, result);
        }
        if (method === 'GET' && action === 'storage-export') {
          const storage = entry.config?.storage;
          if (!storage?.enabled || !storage.path) {
            return sendJson(res, 400, { error: 'Persistent [storage] is not enabled for this instance.' });
          }
          const provider = String(storage.provider ?? 'Sqlite').toLowerCase();
          const sourcePath = path.isAbsolute(storage.path) ? storage.path : path.resolve(watcherCwd, storage.path);
          if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
            return sendJson(res, 404, { error: `Storage file does not exist yet: ${sourcePath}` });
          }

          const safeId = id.replace(/[^a-zA-Z0-9._-]+/g, '_');
          const ext = provider === 'json' ? 'json' : 'db';
          const filename = `ad-posts-${safeId}.${ext}`;
          const contentType = provider === 'json' ? 'application/json; charset=utf-8' : 'application/octet-stream';

          let dataBuffer;
          let tempSnapshot = null;
          try {
            if (provider === 'sqlite') {
              // Use VACUUM INTO for a consistent single-file snapshot even if the watcher is running
              tempSnapshot = path.join(os.tmpdir(), `rew-export-${crypto.randomBytes(6).toString('hex')}.db`);
              try {
                const db = new DatabaseSync(sourcePath, { readOnly: true });
                try {
                  const escaped = tempSnapshot.replace(/'/g, "''");
                  db.exec(`VACUUM INTO '${escaped}'`);
                } finally {
                  db.close();
                }
                dataBuffer = fs.readFileSync(tempSnapshot);
              } catch {
                // Fallback to direct file read if VACUUM INTO is unavailable
                dataBuffer = fs.readFileSync(sourcePath);
              }
            } else {
              dataBuffer = fs.readFileSync(sourcePath);
            }
          } finally {
            if (tempSnapshot) {
              try {
                if (fs.existsSync(tempSnapshot)) fs.unlinkSync(tempSnapshot);
              } catch {
                // ignore
              }
            }
          }

          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Content-Length': String(dataBuffer.length),
            'Cache-Control': 'no-store'
          });
          res.end(dataBuffer);
          return;
        }
        if (method === 'POST' && action === 'storage-import') {
          const storage = entry.config?.storage;
          if (!storage?.enabled || !storage.path) {
            return sendJson(res, 400, { error: 'Enable persistent [storage] and set its path before importing a database.' });
          }
          const provider = String(storage.provider ?? 'Sqlite').toLowerCase();
          if (provider !== 'sqlite' && provider !== 'json') {
            return sendJson(res, 400, { error: `Unsupported storage provider '${storage.provider}'.` });
          }

          const targetPath = path.isAbsolute(storage.path) ? storage.path : path.resolve(watcherCwd, storage.path);
          const dir = path.dirname(targetPath);
          const payload = await readBinaryBody(req);
          if (!payload || payload.length === 0) {
            return sendJson(res, 400, { error: 'Uploaded file is empty.' });
          }

          fs.mkdirSync(dir, { recursive: true });
          const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
          let importedCount = 0;

          try {
            if (provider === 'sqlite') {
              const header = payload.subarray(0, 16).toString('utf8');
              if (!header.startsWith('SQLite format 3\0')) {
                return sendJson(res, 400, { error: 'Uploaded file is not a valid SQLite 3 database.' });
              }
              fs.writeFileSync(tmpPath, payload);
              let db;
              try {
                db = new DatabaseSync(tmpPath, { readOnly: true });
                const tbl = db
                  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ad_posts'")
                  .get();
                if (!tbl) {
                  return sendJson(res, 400, { error: "SQLite database does not contain an 'ad_posts' table." });
                }
                const row = db.prepare('SELECT COUNT(*) AS cnt FROM ad_posts').get();
                importedCount = Number(row?.cnt ?? 0);
              } catch (dbErr) {
                return sendJson(res, 400, { error: `Invalid SQLite database: ${dbErr.message}` });
              } finally {
                if (db) db.close();
              }
            } else {
              let parsed;
              try {
                parsed = JSON.parse(payload.toString('utf8'));
              } catch (jsonErr) {
                return sendJson(res, 400, { error: `Invalid JSON store file: ${jsonErr.message}` });
              }
              if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.posts)) {
                return sendJson(res, 400, { error: 'Invalid JSON ad posts store format. Expected { "version": 1, "posts": [...] }.' });
              }
              importedCount = parsed.posts.length;
              fs.writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
            }

            const wasRunning = entry.status === 'running' || entry.status === 'starting';
            if (wasRunning) {
              await processManager.stop(id, { preserveAutoStart: true });
            }

            fs.renameSync(tmpPath, targetPath);

            // Clean up any stale SQLite sidecar files
            if (provider === 'sqlite') {
              for (const suffix of ['-wal', '-shm', '-journal']) {
                const sidecar = `${targetPath}${suffix}`;
                try {
                  if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
                } catch {
                  // ignore
                }
              }
            }

            let instance = processManager.getInstanceSnapshot(id);
            if (wasRunning) {
              instance = processManager.start(id);
            }

            return sendJson(res, 200, {
              imported: true,
              provider,
              path: storage.path,
              count: importedCount,
              restarted: wasRunning,
              instance
            });
          } catch (err) {
            try {
              if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch {
              // ignore
            }
            return sendJson(res, 500, { error: `Failed to import database: ${err.message}` });
          }
        }
        if (method === 'GET' && action === 'logs') {
          return sendJson(res, 200, { logs: processManager.getLogs(id) });
        }
        if (method === 'GET' && action === 'cookies') {
          const rawPath = entry.config?.nodejs?.path_to_cookies_file?.trim() || '';
          if (!rawPath) {
            return sendJson(res, 200, { path: '', resolvedPath: null, exists: false, content: '' });
          }
          const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(watcherCwd, rawPath);
          if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
            return sendJson(res, 200, { path: rawPath, resolvedPath, exists: false, content: '' });
          }
          try {
            const content = fs.readFileSync(resolvedPath, 'utf8');
            return sendJson(res, 200, { path: rawPath, resolvedPath, exists: true, content });
          } catch (err) {
            return sendJson(res, 500, { error: `Failed to read cookies file: ${err.message}` });
          }
        }
        if (method === 'PUT' && action === 'cookies') {
          const body = await readJsonBody(req);
          const rawContent = typeof body.content === 'string' ? body.content.trim() : '';
          if (!rawContent) {
            return sendJson(res, 400, { error: 'Cookies JSON content cannot be empty.' });
          }

          let parsed;
          try {
            parsed = JSON.parse(rawContent);
          } catch (err) {
            return sendJson(res, 400, { error: `Invalid JSON: ${err.message}` });
          }

          if (!Array.isArray(parsed)) {
            return sendJson(res, 400, { error: 'Cookies JSON must be an array of cookie objects (e.g. [{ "name": "...", "value": "...", "domain": "..." }]).' });
          }
          for (let i = 0; i < parsed.length; i++) {
            const c = parsed[i];
            if (!c || typeof c !== 'object' || Array.isArray(c)) {
              return sendJson(res, 400, { error: `Cookie at index ${i} must be an object.` });
            }
            if (typeof c.name !== 'string' || !c.name.trim()) {
              return sendJson(res, 400, { error: `Cookie at index ${i} is missing a non-empty "name".` });
            }
            if (typeof c.value !== 'string') {
              return sendJson(res, 400, { error: `Cookie at index ${i} must have a string "value".` });
            }
            if (typeof c.domain !== 'string' && typeof c.url !== 'string') {
              return sendJson(res, 400, { error: `Cookie at index ${i} must have a "domain" or "url".` });
            }
          }

          const requestedPath =
            (typeof body.path === 'string' ? body.path.trim() : '') ||
            entry.config?.nodejs?.path_to_cookies_file?.trim() ||
            '';
          const safeId = Buffer.from(id, 'utf8').toString('base64url');
          const defaultPath = path.join(dataDir, 'cookies', `${safeId}.json`);
          const targetPath = requestedPath
            ? (path.isAbsolute(requestedPath) ? requestedPath : path.resolve(watcherCwd, requestedPath))
            : defaultPath;
          const displayPath = requestedPath || defaultPath;

          try {
            const dir = path.dirname(targetPath);
            fs.mkdirSync(dir, { recursive: true });
            const formatted = JSON.stringify(parsed, null, 2) + '\n';
            const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
            try {
              fs.writeFileSync(tmpPath, formatted, 'utf8');
              fs.renameSync(tmpPath, targetPath);
            } catch (writeErr) {
              try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
              } catch {
                // ignore
              }
              throw writeErr;
            }
            return sendJson(res, 200, {
              saved: true,
              path: displayPath,
              resolvedPath: targetPath,
              count: parsed.length,
              content: formatted
            });
          } catch (err) {
            const isReadOnly = err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM';
            const statusCode = isReadOnly ? 403 : 500;
            const message = isReadOnly
              ? `Cookies file is read-only (${err.code}). Mount cookies.json read-write or clear the path to store in dashboard-data.`
              : `Failed to save cookies file: ${err.message}`;
            return sendJson(res, statusCode, { error: message });
          }
        }
      }

      // Static frontend assets
      if (method === 'GET' && serveStaticFile(pathname, res)) {
        return;
      }

      // Fallback to index.html for SPA navigation on non-API GET requests
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        if (serveStaticFile('/index.html', res)) return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });

  async function close() {
    clearInterval(heartbeatInterval);
    if (externalScanTimer) clearInterval(externalScanTimer);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await processManager.stopAll({ preserveAutoStart: true });
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, processManager, statsStore, auth, close };
}

// Direct CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number.parseInt(process.env.PORT ?? '8080', 10);
  const host = process.env.HOST ?? '0.0.0.0';
  const app = createDashboardApp({ argv: process.argv.slice(2) });

  app.server.listen(port, host, async () => {
    const authState = app.auth.enabled ? 'enabled (Basic Auth)' : 'disabled';
    console.log(`[Dashboard] Listening on http://${host}:${port} (auth: ${authState})`);
    console.log(`[Dashboard] Instances dir: ${app.processManager.instancesDir}`);
    await app.processManager.scanExternal();
    console.log(`[Dashboard] Discovered ${app.processManager.listInstances().length} instance(s).`);
    await app.processManager.autoStartSavedInstances();
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Dashboard] Received ${signal}, stopping running watcher instances...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

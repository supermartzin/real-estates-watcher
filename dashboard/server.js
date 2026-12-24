import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBasicAuth } from './lib/auth.js';
import { StatsStore } from './lib/stats-store.js';
import { ProcessManager } from './lib/process-manager.js';
import { readAdsForInstance } from './lib/ads-reader.js';
import { parseExplicitConfigEntries } from './lib/external-scanner.js';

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
          const instance = processManager.registerInstance({
            name: body.name,
            configPath: body.configPath
          });
          return sendJson(res, 201, { instance });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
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
        if (method === 'GET' && action === 'logs') {
          return sendJson(res, 200, { logs: processManager.getLogs(id) });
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

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDashboardApp } from '../server.js';

const MOCK_WATCHER_SCRIPT = `
const readline = require('node:readline');
console.log('2026-12-24 10:00:00.0000 [INFO] > (ConsoleRunner.Main:79): Starting Real estate Watcher engine...');
console.log('2026-12-24 10:00:00.1000 [DEBUG] > (RealEstateAdsPortalBase.GetAdsDirectlyAsync:132): (Reality.idnes.cz): Parsed 14 ads from page.');
console.log('2026-12-24 10:00:00.2000 [INFO] > (RealEstatesWatchEngine.StartCoreAsync:141): Real estates Watcher has been started with initial ads check and periodic checking interval of 10 minute(s), next check scheduled at 12/24/2026 10:10:00.');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === 'exit') {
    console.log('2026-12-24 10:00:05.0000 [INFO] > (RealEstatesWatchEngine.StopAsync:279): Real estates Watcher has been stopped.');
    process.exit(0);
  }
});
`;

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for condition');
}

test('Dashboard server lifecycle: auth, start, stats capture, config edit, graceful stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rew-dash-e2e-'));
  const instancesDir = path.join(tmpDir, 'instances');
  const dataDir = path.join(tmpDir, 'dashboard-data');
  const mockScript = path.join(tmpDir, 'mock-watcher.cjs');
  fs.mkdirSync(path.join(instancesDir, 'demo'), { recursive: true });
  fs.writeFileSync(mockScript, MOCK_WATCHER_SCRIPT, 'utf8');
  fs.writeFileSync(
    path.join(instancesDir, 'demo', 'config.ini'),
    `[general]
check_interval_minutes=10
perform_check_on_startup=true
enable_multiple_portal_instances=true

[portals]
0=https://reality.idnes.cz/s/prodej/byty/

[email]
enabled=false
password=keep-me-secret

[file]
enabled=false

[storage]
enabled=false
`,
    'utf8'
  );

  const app = createDashboardApp({
    watcherCwd: tmpDir,
    instancesDir,
    dataDir,
    watcherBin: process.execPath,
    watcherArgsPrefix: [mockScript],
    authUser: 'admin',
    authPassword: 'secret-password',
    externalScanIntervalMs: 0,
    externalScanner: async () => [],
    gracefulStopMs: 2000,
    forceKillMs: 3000
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeader = 'Basic ' + Buffer.from('admin:secret-password').toString('base64');

  try {
    // 1. Unauthenticated request returns 401
    const unauthRes = await fetch(`${baseUrl}/api/instances`);
    assert.equal(unauthRes.status, 401);

    // 2. Authenticated list returns discovered instance
    const listRes = await fetch(`${baseUrl}/api/instances`, { headers: { Authorization: authHeader } });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.instances.length, 1);
    assert.equal(listJson.instances[0].id, 'demo');
    assert.equal(listJson.instances[0].status, 'stopped');

    // 3. Start instance and wait for initial run stats to be recorded
    const startRes = await fetch(`${baseUrl}/api/instances/demo/start`, {
      method: 'POST',
      headers: { Authorization: authHeader }
    });
    assert.equal(startRes.status, 200);

    await waitFor(async () => {
      const statsRes = await fetch(`${baseUrl}/api/instances/demo/stats`, {
        headers: { Authorization: authHeader }
      });
      const stats = await statsRes.json();
      return stats.totalRuns >= 1;
    });

    const statsRes = await fetch(`${baseUrl}/api/instances/demo/stats`, {
      headers: { Authorization: authHeader }
    });
    const stats = await statsRes.json();
    assert.equal(stats.totalRuns, 1);
    assert.equal(stats.lastRun.portals['Reality.idnes.cz'].count, 14);

    // 4. Read redacted config and update interval while preserving email password
    const cfgRes = await fetch(`${baseUrl}/api/instances/demo/config`, {
      headers: { Authorization: authHeader }
    });
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.config.email.password, '');
    assert.equal(cfgJson.config.email.hasPassword, true);

    cfgJson.config.general.check_interval_minutes = 25;
    const putRes = await fetch(`${baseUrl}/api/instances/demo/config`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(cfgJson.config)
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.instance.configDirty, true);

    const diskIni = fs.readFileSync(path.join(instancesDir, 'demo', 'config.ini'), 'utf8');
    assert.ok(diskIni.includes('check_interval_minutes=25'));
    assert.ok(diskIni.includes('password=keep-me-secret'));

    // 4a. Export .ini omits email password for security
    const exportRes = await fetch(`${baseUrl}/api/instances/demo/config-export`, {
      headers: { Authorization: authHeader }
    });
    assert.equal(exportRes.status, 200);
    assert.ok((exportRes.headers.get('content-disposition') || '').includes('config-demo.ini'));
    const exportedIni = await exportRes.text();
    assert.ok(exportedIni.includes('check_interval_minutes=25'));
    assert.ok(!exportedIni.includes('keep-me-secret'));

    // 4b. Direct Cookies JSON validation & persistence
    const badCookiesRes = await fetch(`${baseUrl}/api/instances/demo/cookies`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '{"not":"an array"}' })
    });
    assert.equal(badCookiesRes.status, 400);

    const validCookies = JSON.stringify([
      { name: 'euconsent-v2', value: 'abc123', domain: '.sreality.cz', path: '/' }
    ]);
    const saveCookiesRes = await fetch(`${baseUrl}/api/instances/demo/cookies`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: validCookies })
    });
    assert.equal(saveCookiesRes.status, 200);
    const saveCookiesJson = await saveCookiesRes.json();
    assert.equal(saveCookiesJson.count, 1);
    assert.ok(fs.existsSync(saveCookiesJson.resolvedPath));

    // 5. Graceful stop via stdin 'exit'
    const stopRes = await fetch(`${baseUrl}/api/instances/demo/stop`, {
      method: 'POST',
      headers: { Authorization: authHeader }
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.instance.status, 'stopped');
    assert.equal(stopJson.instance.lastExitCode, 0);

    // 6. Storage DB import & export (SQLite)
    cfgJson.config.storage = { enabled: true, provider: 'Sqlite', path: 'imported.db' };
    const enableStorageRes = await fetch(`${baseUrl}/api/instances/demo/config`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(cfgJson.config)
    });
    assert.equal(enableStorageRes.status, 200);

    // Reject invalid non-SQLite upload
    const badDbRes = await fetch(`${baseUrl}/api/instances/demo/storage-import`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not a sqlite file')
    });
    assert.equal(badDbRes.status, 400);

    // Build a valid SQLite ad_posts DB and import it
    const srcDbPath = path.join(tmpDir, 'source.db');
    const srcDb = new DatabaseSync(srcDbPath);
    srcDb.exec(`
      CREATE TABLE ad_posts (
        canonical_url TEXT PRIMARY KEY,
        ads_portal_name TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        price TEXT NOT NULL,
        currency INTEGER NOT NULL,
        layout INTEGER NOT NULL,
        floor_area TEXT NULL,
        additional_fees TEXT NULL,
        price_comment TEXT NULL,
        address TEXT NOT NULL,
        web_url TEXT NOT NULL,
        image_url TEXT NULL,
        publish_time_utc TEXT NULL,
        first_seen_at_utc TEXT NOT NULL
      );
    `);
    srcDb
      .prepare('INSERT INTO ad_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'https://sreality.cz/detail/777',
        'Sreality.cz',
        'Imported flat 2+kk',
        '',
        '5100000',
        0,
        3,
        '52',
        null,
        null,
        'Brno',
        'https://sreality.cz/detail/777',
        null,
        null,
        '2026-12-24T20:00:00.000Z'
      );
    srcDb.close();

    const importRes = await fetch(`${baseUrl}/api/instances/demo/storage-import`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/octet-stream' },
      body: fs.readFileSync(srcDbPath)
    });
    assert.equal(importRes.status, 200);
    const importJson = await importRes.json();
    assert.equal(importJson.imported, true);
    assert.equal(importJson.count, 1);

    // Verify exported DB is a valid SQLite file and ads endpoint sees the imported row
    const exportDbRes = await fetch(`${baseUrl}/api/instances/demo/storage-export`, {
      headers: { Authorization: authHeader }
    });
    assert.equal(exportDbRes.status, 200);
    const exportedBytes = Buffer.from(await exportDbRes.arrayBuffer());
    assert.ok(exportedBytes.subarray(0, 16).toString('utf8').startsWith('SQLite format 3\0'));

    const adsAfterImport = await (
      await fetch(`${baseUrl}/api/instances/demo/ads`, { headers: { Authorization: authHeader } })
    ).json();
    assert.equal(adsAfterImport.total, 1);
    assert.equal(adsAfterImport.items[0].title, 'Imported flat 2+kk');
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hybrid discovery: register custom config path, detect external process, and adopt into dashboard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rew-dash-hybrid-'));
  const instancesDir = path.join(tmpDir, 'instances');
  const customDir = path.join(tmpDir, 'elsewhere');
  const dataDir = path.join(tmpDir, 'dashboard-data');
  const mockScript = path.join(tmpDir, 'mock-watcher.cjs');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(mockScript, MOCK_WATCHER_SCRIPT, 'utf8');

  const customConfigPath = path.join(customDir, 'custom-search.ini');
  const externalConfigPath = path.join(customDir, 'ext-search.ini');
  const minimalIni = `[general]
check_interval_minutes=15
perform_check_on_startup=true
enable_multiple_portal_instances=true

[portals]
0=https://reality.idnes.cz/s/prodej/byty/

[email]
enabled=false

[file]
enabled=false

[storage]
enabled=false
`;
  fs.writeFileSync(customConfigPath, minimalIni, 'utf8');
  fs.writeFileSync(externalConfigPath, minimalIni, 'utf8');

  let fakeExternalAlive = true;
  const app = createDashboardApp({
    watcherCwd: tmpDir,
    instancesDir,
    dataDir,
    watcherBin: process.execPath,
    watcherArgsPrefix: [mockScript],
    externalScanIntervalMs: 0,
    externalScanner: async () =>
      fakeExternalAlive
        ? [{ pid: 999999, configPath: externalConfigPath, cwd: customDir, name: 'ext-search', commandLine: '' }]
        : [],
    gracefulStopMs: 2000,
    forceKillMs: 3000
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Register an arbitrary config path via API
    const addRes = await fetch(`${baseUrl}/api/instances`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My Custom', configPath: customConfigPath })
    });
    assert.equal(addRes.status, 201);
    const added = (await addRes.json()).instance;
    assert.equal(added.source, 'registered');
    assert.equal(added.configPath, customConfigPath);

    // 2. Scan external processes via reload
    const reloadRes = await fetch(`${baseUrl}/api/instances/reload`, { method: 'POST' });
    assert.equal(reloadRes.status, 200);
    const { instances } = await reloadRes.json();
    const ext = instances.find((i) => i.configPath === externalConfigPath);
    assert.ok(ext, 'External process should be discovered from its --config argument');
    assert.equal(ext.status, 'external');
    assert.equal(ext.isExternal, true);

    // 3. Adopt external process into dashboard supervision
    fakeExternalAlive = false;
    const adoptRes = await fetch(`${baseUrl}/api/instances/${encodeURIComponent(ext.id)}/adopt`, {
      method: 'POST'
    });
    assert.equal(adoptRes.status, 200);
    const adopted = (await adoptRes.json()).instance;
    assert.equal(adopted.source, 'registered');
    assert.equal(adopted.isExternal, false);

    // Wait for adopted process to emit its initial run stats
    await waitFor(async () => {
      const s = await (await fetch(`${baseUrl}/api/instances/${encodeURIComponent(ext.id)}/stats`)).json();
      return s.totalRuns >= 1;
    });

    // 4. Unregister the manually added instance (config file remains on disk)
    const delRes = await fetch(`${baseUrl}/api/instances/${encodeURIComponent(added.id)}`, {
      method: 'DELETE'
    });
    assert.equal(delRes.status, 200);
    assert.ok(fs.existsSync(customConfigPath), 'Config file on disk must not be deleted');
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

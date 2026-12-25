import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { discoverInstances } from './instance-discovery.js';
import { InstanceLogParser } from './log-parser.js';
import { parseIniConfig, redactConfig, serializeIniConfig, writeConfigFileAtomically } from './config-parser.js';
import { scanExternalWatcherProcesses } from './external-scanner.js';

const MAX_LOG_LINES = 500;

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readConfigSafe(configPath) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return { config: parseIniConfig(raw), configError: null };
  } catch (err) {
    return { config: null, configError: err.message };
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class ProcessManager extends EventEmitter {
  constructor({
    instancesDir,
    explicitConfigs = [],
    watcherBin,
    watcherArgsPrefix = [],
    watcherCwd,
    statsStore,
    externalScanner = scanExternalWatcherProcesses,
    gracefulStopMs = 10000,
    forceKillMs = 15000
  }) {
    super();
    this.instancesDir = instancesDir;
    this.explicitConfigs = explicitConfigs;
    this.watcherBin = watcherBin;
    this.watcherArgsPrefix = watcherArgsPrefix;
    this.watcherCwd = watcherCwd;
    this.statsStore = statsStore;
    this.externalScanner = externalScanner;
    this.gracefulStopMs = gracefulStopMs;
    this.forceKillMs = forceKillMs;
    this.instances = new Map();
  }

  _findByConfigPath(configPath) {
    const targetKey = normalizePathKey(configPath);
    for (const entry of this.instances.values()) {
      if (normalizePathKey(entry.configPath) === targetKey) {
        return entry;
      }
    }
    return null;
  }

  _uniqueId(preferredName) {
    const base = String(preferredName || 'instance').trim() || 'instance';
    let candidate = base;
    let suffix = 2;
    while (this.instances.has(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    return candidate;
  }

  reloadConfigs() {
    const desired = [];
    const seenPaths = new Set();

    const addCandidate = (id, name, configPath, source) => {
      const key = normalizePathKey(configPath);
      if (seenPaths.has(key)) return;
      seenPaths.add(key);
      const { config, configError } = readConfigSafe(configPath);
      desired.push({ id, name, configPath: path.resolve(configPath), source, config, configError });
    };

    // 1. Directory-discovered instances
    for (const item of discoverInstances(this.instancesDir)) {
      addCandidate(item.id, item.name, item.configPath, 'directory');
    }

    // 2. Explicit CLI / env --config paths
    for (const item of this.explicitConfigs) {
      addCandidate(item.id, item.name, item.configPath, 'cli');
    }

    // 3. UI-registered / adopted instances persisted in state.json
    for (const item of this.statsStore.getRegisteredInstances()) {
      addCandidate(item.id, item.name, item.configPath, 'registered');
    }

    const activeIds = new Set();
    for (const item of desired) {
      let existing = this.instances.get(item.id) ?? this._findByConfigPath(item.configPath);
      if (existing) {
        existing.configPath = item.configPath;
        existing.config = item.config;
        existing.configError = item.configError;
        if (existing.source === 'external') {
          existing.source = item.source;
        }
        activeIds.add(existing.id);
      } else {
        const id = this.instances.has(item.id) ? this._uniqueId(item.id) : item.id;
        this.instances.set(id, this._createEntry({ ...item, id }));
        activeIds.add(id);
      }
    }

    // Remove stale non-external, non-running instances whose config disappeared
    for (const [id, entry] of this.instances.entries()) {
      if (!activeIds.has(id) && !entry.process && !entry.externalPid) {
        this.instances.delete(id);
      }
    }

    this.emit('instances-updated', this.listInstances());
    return this.listInstances();
  }

  /**
   * Scans OS processes for externally running RealEstatesWatcher.UI.Console
   * instances and matches or registers them via their --config argument.
   */
  async scanExternal() {
    const ownedPids = new Set();
    for (const entry of this.instances.values()) {
      if (entry.pid) ownedPids.add(entry.pid);
    }

    let externalProcs = [];
    try {
      externalProcs = await this.externalScanner(ownedPids);
    } catch {
      return this.listInstances();
    }

    const matchedExternalIds = new Set();
    let changed = false;

    for (const proc of externalProcs) {
      let entry = this._findByConfigPath(proc.configPath);
      if (entry) {
        if (!entry.process && entry.externalPid !== proc.pid) {
          entry.externalPid = proc.pid;
          entry.status = 'external';
          changed = true;
        }
        matchedExternalIds.add(entry.id);
      } else {
        const id = this._uniqueId(`ext-${proc.name}`);
        const { config, configError } = readConfigSafe(proc.configPath);
        const created = this._createEntry({
          id,
          name: proc.name,
          configPath: proc.configPath,
          source: 'external',
          config,
          configError
        });
        created.externalPid = proc.pid;
        created.status = 'external';
        this.instances.set(id, created);
        matchedExternalIds.add(id);
        changed = true;
      }
    }

    // Clear externalPid for processes that exited
    for (const [id, entry] of this.instances.entries()) {
      if (entry.externalPid && !matchedExternalIds.has(id)) {
        entry.externalPid = null;
        if (!entry.process && entry.status === 'external') {
          entry.status = 'stopped';
        }
        if (entry.source === 'external' && !entry.process) {
          this.instances.delete(id);
        }
        changed = true;
      }
    }

    if (changed) {
      this.emit('instances-updated', this.listInstances());
    }
    return this.listInstances();
  }

  createInstance({ name, iniContent = null } = {}) {
    const trimmedName = String(name ?? '').trim();
    if (!trimmedName) {
      throw new Error('Instance name is required.');
    }

    const safeDir = trimmedName
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '');
    if (!safeDir) {
      throw new Error('Instance name must contain at least one letter or digit.');
    }

    const instancesRoot = path.resolve(this.instancesDir);
    const targetDir = path.resolve(instancesRoot, safeDir);
    if (!targetDir.startsWith(instancesRoot + path.sep)) {
      throw new Error('Invalid instance name.');
    }

    const configPath = path.join(targetDir, 'config.ini');
    if (this.instances.has(safeDir) || fs.existsSync(configPath)) {
      throw new Error(`Instance '${safeDir}' already exists.`);
    }

    let serializedIni;
    if (typeof iniContent === 'string' && iniContent.trim().length > 0) {
      const parsed = parseIniConfig(iniContent);
      serializedIni = serializeIniConfig(parsed, parsed);
    } else if (iniContent !== null && iniContent !== undefined) {
      throw new Error('Uploaded .ini file is empty.');
    } else {
      const defaultConfig = {
        general: {
          check_interval_minutes: 10,
          start_periodic_check_at: '',
          perform_check_on_startup: true,
          enable_multiple_portal_instances: true
        },
        gcloud: {
          enable_cloud_logging: false,
          application_id: safeDir,
          project_id: '',
          service_name: ''
        },
        portals: [],
        email: {
          enabled: false,
          from: '',
          to: [],
          cc: [],
          bcc: [],
          sender_name: '',
          username: '',
          password: '',
          smtp_server_host: '',
          smtp_server_port: null,
          use_secure_connection: true,
          skip_initial_notification: false
        },
        file: {
          enabled: false,
          main_path: path.posix.join('output', `${safeDir}.html`),
          separate_new_posts: false,
          new_posts_path: '',
          print_format: 'Html'
        },
        basic: {
          enabled: false,
          price_min: null,
          price_max: null,
          layouts: [],
          floor_area_min: null,
          floor_area_max: null
        },
        nodejs: {
          enabled: false,
          path_to_node_executable: '',
          path_to_script: './scraper/index.js',
          page_scraping_timeout_seconds: 60,
          path_to_cookies_file: './scraper/cookies.json'
        },
        storage: {
          enabled: true,
          provider: 'Sqlite',
          path: path.posix.join('data', `${safeDir}.db`)
        }
      };
      serializedIni = serializeIniConfig(defaultConfig);
    }

    fs.mkdirSync(targetDir, { recursive: true });
    writeConfigFileAtomically(configPath, serializedIni);

    const parsedConfig = parseIniConfig(serializedIni);
    const entry = this._createEntry({
      id: safeDir,
      name: safeDir,
      configPath,
      source: 'directory',
      config: parsedConfig,
      configError: null
    });

    this.instances.set(safeDir, entry);
    this.emit('instances-updated', this.listInstances());
    return this.getInstanceSnapshot(safeDir);
  }

  registerInstance({ name, configPath }) {
    if (!configPath || !String(configPath).trim()) {
      throw new Error('configPath is required.');
    }
    const resolved = path.resolve(String(configPath).trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Config file not found: ${resolved}`);
    }

    const existing = this._findByConfigPath(resolved);
    if (existing) {
      if (existing.source === 'external') {
        existing.source = 'registered';
        this.statsStore.registerInstance({ id: existing.id, name: existing.name, configPath: resolved });
        this.emit('instances-updated', this.listInstances());
      }
      return this.getInstanceSnapshot(existing.id);
    }

    const baseName =
      (name && String(name).trim()) ||
      (path.basename(resolved, path.extname(resolved)).toLowerCase() === 'config'
        ? path.basename(path.dirname(resolved))
        : path.basename(resolved, path.extname(resolved)));

    const id = this._uniqueId(baseName);
    const { config, configError } = readConfigSafe(resolved);
    const entry = this._createEntry({
      id,
      name: baseName,
      configPath: resolved,
      source: 'registered',
      config,
      configError
    });

    this.instances.set(id, entry);
    this.statsStore.registerInstance({ id, name: baseName, configPath: resolved });
    this.emit('instances-updated', this.listInstances());
    return this.getInstanceSnapshot(id);
  }

  async unregisterInstance(id) {
    const entry = this.instances.get(id);
    if (!entry) {
      throw new Error(`Instance '${id}' not found.`);
    }
    if (entry.source !== 'registered') {
      throw new Error(`Only manually registered instances can be removed (source is '${entry.source}').`);
    }
    if (entry.process || entry.externalPid) {
      await this.stop(id);
    }
    this.statsStore.unregisterInstance(id);
    this.instances.delete(id);
    this.emit('instances-updated', this.listInstances());
    return this.listInstances();
  }

  /**
   * Stops an externally running watcher process, registers its configPath,
   * and starts it under dashboard supervision so stdout stats & graceful stop work.
   */
  async adoptExternal(id) {
    const entry = this.instances.get(id);
    if (!entry) {
      throw new Error(`Instance '${id}' not found.`);
    }
    if (entry.externalPid) {
      await this._terminateExternalPid(entry.externalPid);
      entry.externalPid = null;
      entry.status = 'stopped';
    }
    if (entry.source === 'external') {
      entry.source = 'registered';
      this.statsStore.registerInstance({
        id: entry.id,
        name: entry.name,
        configPath: entry.configPath
      });
    }
    return this.start(entry.id);
  }

  async _terminateExternalPid(pid) {
    if (!pid || !isPidAlive(pid)) return;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }

  _createEntry(discovered) {
    const parser = new InstanceLogParser({
      onRunComplete: (run) => {
        this.statsStore.recordRun(discovered.id, run);
        this.emit('run', { instanceId: discovered.id, run });
        this.emit('status', this.getInstanceSnapshot(discovered.id));
      },
      onNextCheck: (nextCheckAt) => {
        const entry = this.instances.get(discovered.id);
        if (entry) {
          entry.nextCheckAt = nextCheckAt;
          if (entry.status === 'starting' && nextCheckAt) {
            entry.status = 'running';
          }
          this.emit('status', this.getInstanceSnapshot(discovered.id));
        }
      },
      onError: (message) => {
        const entry = this.instances.get(discovered.id);
        if (entry) {
          entry.lastError = message;
          this.emit('status', this.getInstanceSnapshot(discovered.id));
        }
      }
    });

    return {
      id: discovered.id,
      name: discovered.name,
      configPath: discovered.configPath,
      source: discovered.source ?? 'directory',
      config: discovered.config,
      configError: discovered.configError,
      status: 'stopped',
      pid: null,
      externalPid: null,
      startedAt: null,
      stoppedAt: null,
      lastExitCode: null,
      lastError: null,
      nextCheckAt: null,
      configDirty: false,
      process: null,
      stopPromise: null,
      stdoutBuffer: '',
      stderrBuffer: '',
      logs: [],
      parser
    };
  }

  async autoStartSavedInstances() {
    for (const [id, entry] of this.instances.entries()) {
      if (this.statsStore.isAutoStart(id) && !entry.configError && !entry.externalPid) {
        try {
          this.start(id);
        } catch (err) {
          entry.lastError = err.message;
        }
      }
    }
  }

  getInstance(id) {
    return this.instances.get(id) ?? null;
  }

  getInstanceSnapshot(id) {
    const entry = this.instances.get(id);
    if (!entry) return null;
    const summary = this.statsStore.getSummary(id, 1);
    const activePortals = (entry.config?.portals ?? []).filter((p) => p.enabled);

    return {
      id: entry.id,
      name: entry.name,
      configPath: entry.configPath,
      source: entry.source,
      configError: entry.configError,
      status: entry.status,
      pid: entry.pid ?? entry.externalPid,
      externalPid: entry.externalPid,
      isExternal: Boolean(entry.externalPid && !entry.process),
      startedAt: entry.startedAt,
      stoppedAt: entry.stoppedAt,
      lastExitCode: entry.lastExitCode,
      lastError: entry.lastError,
      nextCheckAt: entry.nextCheckAt,
      configDirty: entry.configDirty,
      autoStart: this.statsStore.isAutoStart(id),
      checkIntervalMinutes: entry.config?.general?.check_interval_minutes ?? null,
      activePortalsCount: activePortals.length,
      totalPortalsCount: (entry.config?.portals ?? []).length,
      storageEnabled: Boolean(entry.config?.storage?.enabled),
      storageProvider: entry.config?.storage?.provider ?? null,
      fileHandlerEnabled: Boolean(entry.config?.file?.enabled),
      totalRuns: summary.totalRuns,
      totalErrors: summary.totalErrors,
      lastRun: summary.lastRun
    };
  }

  listInstances() {
    return [...this.instances.keys()].map((id) => this.getInstanceSnapshot(id));
  }

  getLogs(id) {
    const entry = this.instances.get(id);
    return entry ? entry.logs : [];
  }

  getRedactedConfig(id) {
    const entry = this.instances.get(id);
    if (!entry) return null;
    if (!entry.config) return null;
    return redactConfig(entry.config);
  }

  updateConfig(id, newConfigPayload) {
    const entry = this.instances.get(id);
    if (!entry) {
      throw new Error(`Instance '${id}' not found.`);
    }

    let existingConfig = entry.config;
    if (!existingConfig && fs.existsSync(entry.configPath)) {
      existingConfig = parseIniConfig(fs.readFileSync(entry.configPath, 'utf8'));
    }

    const iniContent = serializeIniConfig(newConfigPayload, existingConfig);
    writeConfigFileAtomically(entry.configPath, iniContent);

    entry.config = parseIniConfig(iniContent);
    entry.configError = null;
    if (entry.status === 'running' || entry.status === 'starting' || entry.status === 'external') {
      entry.configDirty = true;
    }

    this.emit('status', this.getInstanceSnapshot(id));
    return redactConfig(entry.config);
  }

  _appendLog(entry, rawLine, stream = 'stdout') {
    const parsed = entry.parser.feedLine(rawLine);
    const logItem = {
      timestamp: parsed.timestamp,
      level: stream === 'stderr' && !parsed.structured ? 'ERROR' : parsed.level,
      message: parsed.message,
      raw: rawLine,
      stream
    };
    entry.logs.push(logItem);
    if (entry.logs.length > MAX_LOG_LINES) {
      entry.logs.splice(0, entry.logs.length - MAX_LOG_LINES);
    }
    this.emit('log', { instanceId: entry.id, log: logItem });
  }

  _consumeStreamChunk(entry, chunk, stream) {
    const bufKey = stream === 'stderr' ? 'stderrBuffer' : 'stdoutBuffer';
    entry[bufKey] += chunk.toString('utf8');
    const lines = entry[bufKey].split(/\r?\n/);
    entry[bufKey] = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length > 0) {
        this._appendLog(entry, line, stream);
      }
    }
  }

  start(id) {
    const entry = this.instances.get(id);
    if (!entry) {
      throw new Error(`Instance '${id}' not found.`);
    }
    if (entry.process) {
      return this.getInstanceSnapshot(id);
    }
    if (entry.externalPid) {
      throw new Error(`Instance '${id}' is already running externally (PID ${entry.externalPid}). Use Adopt to bring it under dashboard control.`);
    }

    // Re-read config from disk before starting
    try {
      const raw = fs.readFileSync(entry.configPath, 'utf8');
      entry.config = parseIniConfig(raw);
      entry.configError = null;
    } catch (err) {
      entry.configError = err.message;
      throw new Error(`Failed to read config for '${id}': ${err.message}`);
    }

    entry.parser.reset();
    entry.stdoutBuffer = '';
    entry.stderrBuffer = '';
    entry.status = 'starting';
    entry.startedAt = new Date().toISOString();
    entry.stoppedAt = null;
    entry.lastError = null;
    entry.lastExitCode = null;
    entry.nextCheckAt = null;
    entry.configDirty = false;
    this.statsStore.setAutoStart(id, true);

    const args = [...this.watcherArgsPrefix, '--config', entry.configPath];
    const child = spawn(this.watcherBin, args, {
      cwd: this.watcherCwd,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    entry.process = child;
    entry.pid = child.pid ?? null;

    child.stdout.on('data', (chunk) => {
      this._consumeStreamChunk(entry, chunk, 'stdout');
      if (entry.status === 'starting') {
        entry.status = 'running';
        this.emit('status', this.getInstanceSnapshot(id));
      }
    });

    child.stderr.on('data', (chunk) => {
      this._consumeStreamChunk(entry, chunk, 'stderr');
    });

    child.on('error', (err) => {
      entry.lastError = `Failed to spawn process: ${err.message}`;
      entry.status = 'error';
      entry.process = null;
      entry.pid = null;
      entry.stoppedAt = new Date().toISOString();
      this.emit('status', this.getInstanceSnapshot(id));
    });

    child.on('exit', (code, signal) => {
      if (entry.stdoutBuffer.trim()) {
        this._appendLog(entry, entry.stdoutBuffer.trim(), 'stdout');
        entry.stdoutBuffer = '';
      }
      if (entry.stderrBuffer.trim()) {
        this._appendLog(entry, entry.stderrBuffer.trim(), 'stderr');
        entry.stderrBuffer = '';
      }

      const wasStopping = entry.status === 'stopping';
      entry.process = null;
      entry.pid = null;
      entry.stoppedAt = new Date().toISOString();
      entry.lastExitCode = code;
      entry.nextCheckAt = null;
      entry.parser.reset();

      if (wasStopping || code === 0) {
        entry.status = 'stopped';
      } else {
        entry.status = 'error';
        if (!entry.lastError) {
          entry.lastError = signal ? `Exited with signal ${signal}` : `Exited with code ${code}`;
        }
      }
      this.emit('status', this.getInstanceSnapshot(id));
    });

    this.emit('status', this.getInstanceSnapshot(id));
    return this.getInstanceSnapshot(id);
  }

  async stop(id, { preserveAutoStart = false } = {}) {
    const entry = this.instances.get(id);
    if (!entry) {
      throw new Error(`Instance '${id}' not found.`);
    }
    if (!preserveAutoStart) {
      this.statsStore.setAutoStart(id, false);
    }

    // Handle externally running process
    if (!entry.process && entry.externalPid) {
      entry.status = 'stopping';
      this.emit('status', this.getInstanceSnapshot(id));
      await this._terminateExternalPid(entry.externalPid);
      entry.externalPid = null;
      entry.status = 'stopped';
      entry.stoppedAt = new Date().toISOString();
      if (entry.source === 'external') {
        this.instances.delete(id);
        this.emit('instances-updated', this.listInstances());
        return null;
      }
      this.emit('status', this.getInstanceSnapshot(id));
      return this.getInstanceSnapshot(id);
    }

    if (!entry.process) {
      entry.status = 'stopped';
      this.emit('status', this.getInstanceSnapshot(id));
      return this.getInstanceSnapshot(id);
    }
    if (entry.stopPromise) {
      await entry.stopPromise;
      return this.getInstanceSnapshot(id);
    }

    const child = entry.process;
    entry.status = 'stopping';
    this.emit('status', this.getInstanceSnapshot(id));

    entry.stopPromise = new Promise((resolve) => {
      let termTimer = null;
      let killTimer = null;

      const cleanup = () => {
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        entry.stopPromise = null;
        resolve();
      };

      child.once('exit', cleanup);

      // Send graceful "exit" command on stdin (ConsoleRunner.WaitForExitSignal)
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write('exit\n');
          child.stdin.end();
        }
      } catch {
        // fallback to signal
      }

      termTimer = setTimeout(() => {
        if (entry.process === child) {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }, this.gracefulStopMs);

      killTimer = setTimeout(() => {
        if (entry.process === child) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, this.forceKillMs);
    });

    await entry.stopPromise;
    return this.getInstanceSnapshot(id);
  }

  async restart(id) {
    const entry = this.instances.get(id);
    if (entry?.externalPid && !entry.process) {
      return this.adoptExternal(id);
    }
    await this.stop(id, { preserveAutoStart: true });
    return this.start(id);
  }

  startAll() {
    const results = [];
    for (const [id, entry] of this.instances.entries()) {
      if (!entry.process && !entry.externalPid && !entry.configError) {
        try {
          results.push(this.start(id));
        } catch {
          results.push(this.getInstanceSnapshot(id));
        }
      }
    }
    return results;
  }

  async stopAll({ preserveAutoStart = false } = {}) {
    const promises = [];
    for (const [id, entry] of this.instances.entries()) {
      if (entry.process) {
        promises.push(this.stop(id, { preserveAutoStart }));
      } else if (!preserveAutoStart && !entry.externalPid) {
        this.statsStore.setAutoStart(id, false);
      }
    }
    await Promise.all(promises);
    return this.listInstances();
  }
}

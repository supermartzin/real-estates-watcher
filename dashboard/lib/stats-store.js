import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_RUNS_PER_INSTANCE = 500;

function safeFileKey(instanceId) {
  return Buffer.from(String(instanceId), 'utf8').toString('base64url');
}

function writeJsonAtomically(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export class StatsStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.runsDir = path.join(this.dataDir, 'runs');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.runsCache = new Map();
    this.state = this._loadState();
  }

  _loadState() {
    try {
      if (fs.existsSync(this.statePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
        return {
          autoStart: parsed?.autoStart && typeof parsed.autoStart === 'object' ? parsed.autoStart : {},
          registeredInstances: Array.isArray(parsed?.registeredInstances) ? parsed.registeredInstances : []
        };
      }
    } catch {
      // ignore corrupt state file
    }
    return { autoStart: {}, registeredInstances: [] };
  }

  _saveState() {
    try {
      writeJsonAtomically(this.statePath, this.state);
    } catch {
      // best effort if data dir is temporarily unavailable
    }
  }

  isAutoStart(instanceId) {
    return Boolean(this.state.autoStart[instanceId]);
  }

  setAutoStart(instanceId, enabled) {
    this.state.autoStart[instanceId] = Boolean(enabled);
    this._saveState();
  }

  getRegisteredInstances() {
    return [...(this.state.registeredInstances ?? [])];
  }

  registerInstance({ id, name, configPath }) {
    const list = this.state.registeredInstances ?? [];
    const idx = list.findIndex((item) => item.id === id);
    const record = { id, name, configPath };
    if (idx >= 0) {
      list[idx] = record;
    } else {
      list.push(record);
    }
    this.state.registeredInstances = list;
    this._saveState();
    return record;
  }

  unregisterInstance(instanceId) {
    const list = this.state.registeredInstances ?? [];
    const next = list.filter((item) => item.id !== instanceId);
    const removed = next.length !== list.length;
    this.state.registeredInstances = next;
    delete this.state.autoStart[instanceId];
    this._saveState();
    return removed;
  }

  _runsFilePath(instanceId) {
    return path.join(this.runsDir, `${safeFileKey(instanceId)}.json`);
  }

  getRuns(instanceId) {
    if (this.runsCache.has(instanceId)) {
      return this.runsCache.get(instanceId);
    }
    const filePath = this._runsFilePath(instanceId);
    let runs = [];
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) runs = parsed;
      }
    } catch {
      runs = [];
    }
    this.runsCache.set(instanceId, runs);
    return runs;
  }

  recordRun(instanceId, run) {
    const runs = this.getRuns(instanceId);
    runs.unshift(run);
    if (runs.length > MAX_RUNS_PER_INSTANCE) {
      runs.length = MAX_RUNS_PER_INSTANCE;
    }
    try {
      writeJsonAtomically(this._runsFilePath(instanceId), runs);
    } catch {
      // best effort
    }
  }

  clearRuns(instanceId) {
    this.runsCache.set(instanceId, []);
    const filePath = this._runsFilePath(instanceId);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }

  getSummary(instanceId, limit = 50) {
    const runs = this.getRuns(instanceId);
    const byPortal = {};
    let totalErrors = 0;

    // Iterate oldest -> newest for chronological portal history
    const chronological = [...runs].reverse();
    for (const run of chronological) {
      totalErrors += Array.isArray(run.errors) ? run.errors.length : 0;
      const portals = run.portals ?? {};
      for (const [portalName, info] of Object.entries(portals)) {
        if (!byPortal[portalName]) {
          byPortal[portalName] = {
            portalName,
            runsCount: 0,
            totalAds: 0,
            minCount: Infinity,
            maxCount: 0,
            lastCount: 0,
            errorCount: 0,
            history: []
          };
        }
        const entry = byPortal[portalName];
        const count = Number(info?.count ?? 0);
        const errs = Array.isArray(info?.errors) ? info.errors.length : 0;
        entry.runsCount += 1;
        entry.totalAds += count;
        entry.minCount = Math.min(entry.minCount, count);
        entry.maxCount = Math.max(entry.maxCount, count);
        entry.lastCount = count;
        entry.errorCount += errs;
        entry.history.push({
          timestamp: run.finishedAt ?? run.startedAt,
          type: run.type,
          count,
          errors: errs
        });
      }
    }

    const portalStats = Object.values(byPortal)
      .map((entry) => ({
        portalName: entry.portalName,
        runsCount: entry.runsCount,
        lastCount: entry.lastCount,
        avgCount: entry.runsCount > 0 ? Math.round((entry.totalAds / entry.runsCount) * 10) / 10 : 0,
        minCount: entry.minCount === Infinity ? 0 : entry.minCount,
        maxCount: entry.maxCount,
        errorCount: entry.errorCount,
        history: entry.history.slice(-30)
      }))
      .sort((a, b) => a.portalName.localeCompare(b.portalName));

    const recentRuns = runs.slice(0, limit);
    const totalDownloadedAvg =
      runs.length > 0
        ? Math.round((runs.reduce((acc, r) => acc + (r.totalDownloaded ?? 0), 0) / runs.length) * 10) / 10
        : 0;

    return {
      totalRuns: runs.length,
      totalErrors,
      avgDownloadedPerRun: totalDownloadedAvg,
      lastRun: runs[0] ?? null,
      byPortal: portalStats,
      runs: recentRuns
    };
  }
}

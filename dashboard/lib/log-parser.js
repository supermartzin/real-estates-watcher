const NLOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+\[([A-Z]+)\]\s+>\s+\(([^)]*)\):\s*(.*)$/;
const PARSED_ADS_RE = /^\(([^)]+)\):\s+Parsed\s+(\d+)\s+ads from page\.$/;
const PORTAL_ERROR_RE = /^Error downloading new Ad posts from '([^']+)':\s*(.*)$/;
const DOWNLOADED_INITIAL_RE = /^Downloaded initial\s+(\d+)\s+post\(s\) from\s+(\d+)\s+portal\(s\)\.$/;
const FILTERED_COUNT_RE = /^Filtered\s+(\d+)\s+post\(s\) from all downloaded posts\.$/;
const WARM_START_RE = /^Warm start completed - delivered\s+(\d+)\s+unseen Ad post\(s\)\.$/;
const PERIODIC_FINISHED_RE = /^Periodic check finished - processed\s+(\d+)\s+ads\.$/;
const STARTED_WITH_CHECK_RE = /^Real estates Watcher has been started with initial ads check.*next check scheduled at\s+(.+)\.$/;
const STARTED_WITHOUT_CHECK_RE = /^Real estates Watcher has been started without initial ads check.*next check at\s+(.+)\.$/;
const NEXT_CHECK_RE = /^Next periodic check is scheduled at\s+(.+)\.$/;
const STARTUP_ERROR_RE = /^Error starting Real estates Watcher:\s*(.*)$/;

function parseNLogTimestamp(tsString) {
  // Format: 2026-12-24 16:00:01.1234
  const isoLike = tsString.replace(' ', 'T');
  const parsed = Date.parse(isoLike);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

export function parseNLogLine(rawLine) {
  const match = NLOG_LINE_RE.exec(rawLine);
  if (!match) {
    return {
      timestamp: new Date().toISOString(),
      level: 'INFO',
      callsite: '',
      message: rawLine,
      raw: rawLine,
      structured: false
    };
  }
  return {
    timestamp: parseNLogTimestamp(match[1]),
    level: match[2],
    callsite: match[3],
    message: match[4].trim(),
    raw: rawLine,
    structured: true
  };
}

/**
 * Stateful parser for a single watcher instance's stdout/stderr log stream.
 * Extracts run boundaries, per-portal downloaded counts, errors, and next check time.
 */
export class InstanceLogParser {
  constructor({ onRunComplete, onNextCheck, onError } = {}) {
    this.onRunComplete = onRunComplete ?? (() => {});
    this.onNextCheck = onNextCheck ?? (() => {});
    this.onError = onError ?? (() => {});
    this.activeRun = null;
  }

  reset() {
    this.activeRun = null;
  }

  _startRun(type, timestamp) {
    this.activeRun = {
      id: `${Date.parse(timestamp) || Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      startedAt: timestamp,
      finishedAt: null,
      durationMs: 0,
      portals: {},
      totalDownloaded: 0,
      filteredCount: null,
      newPostsProcessed: 0,
      errors: []
    };
  }

  _ensurePortalEntry(portalName) {
    if (!this.activeRun) {
      this._startRun('unknown', new Date().toISOString());
    }
    if (!this.activeRun.portals[portalName]) {
      this.activeRun.portals[portalName] = {
        count: 0,
        scrapes: [],
        errors: []
      };
    }
    return this.activeRun.portals[portalName];
  }

  _finishRun(timestamp) {
    if (!this.activeRun) return;
    const run = this.activeRun;
    this.activeRun = null;
    run.finishedAt = timestamp;
    const startMs = Date.parse(run.startedAt);
    const endMs = Date.parse(timestamp);
    run.durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
    this.onRunComplete(run);
  }

  feedLine(rawLine) {
    const entry = parseNLogLine(rawLine);
    const msg = entry.message;

    if (msg === 'Starting Real estate Watcher engine...') {
      this._startRun('initial', entry.timestamp);
      return entry;
    }

    if (msg === 'Periodic check started.') {
      this._startRun('periodic', entry.timestamp);
      return entry;
    }

    let m = PARSED_ADS_RE.exec(msg);
    if (m) {
      const portalName = m[1];
      const count = Number.parseInt(m[2], 10);
      const portalEntry = this._ensurePortalEntry(portalName);
      portalEntry.count += count;
      portalEntry.scrapes.push(count);
      this.activeRun.totalDownloaded += count;
      return entry;
    }

    m = PORTAL_ERROR_RE.exec(msg);
    if (m) {
      const portalName = m[1];
      const errMsg = m[2];
      const portalEntry = this._ensurePortalEntry(portalName);
      portalEntry.errors.push(errMsg);
      this.activeRun.errors.push({ portal: portalName, message: errMsg });
      return entry;
    }

    m = DOWNLOADED_INITIAL_RE.exec(msg);
    if (m && this.activeRun) {
      const total = Number.parseInt(m[1], 10);
      if (this.activeRun.totalDownloaded === 0) {
        this.activeRun.totalDownloaded = total;
      }
      return entry;
    }

    m = FILTERED_COUNT_RE.exec(msg);
    if (m && this.activeRun) {
      this.activeRun.filteredCount = Number.parseInt(m[1], 10);
      return entry;
    }

    if (msg.startsWith('All downloaded posts have been filtered') && this.activeRun) {
      this.activeRun.filteredCount = 0;
      return entry;
    }

    m = WARM_START_RE.exec(msg);
    if (m && this.activeRun) {
      this.activeRun.newPostsProcessed = Number.parseInt(m[1], 10);
      return entry;
    }

    m = STARTED_WITH_CHECK_RE.exec(msg);
    if (m) {
      if (this.activeRun && this.activeRun.newPostsProcessed === 0 && this.activeRun.filteredCount !== null) {
        this.activeRun.newPostsProcessed = this.activeRun.filteredCount;
      }
      this._finishRun(entry.timestamp);
      this.onNextCheck(m[1].trim());
      return entry;
    }

    m = STARTED_WITHOUT_CHECK_RE.exec(msg);
    if (m) {
      this.activeRun = null;
      this.onNextCheck(m[1].trim());
      return entry;
    }

    m = PERIODIC_FINISHED_RE.exec(msg);
    if (m) {
      if (this.activeRun) {
        this.activeRun.newPostsProcessed = Number.parseInt(m[1], 10);
      }
      this._finishRun(entry.timestamp);
      return entry;
    }

    m = NEXT_CHECK_RE.exec(msg);
    if (m) {
      this.onNextCheck(m[1].trim());
      return entry;
    }

    m = STARTUP_ERROR_RE.exec(msg);
    if (m) {
      this.activeRun = null;
      this.onError(m[1]);
      return entry;
    }

    if (msg === 'Real estates Watcher has been stopped.') {
      this.activeRun = null;
      this.onNextCheck(null);
      return entry;
    }

    return entry;
  }
}

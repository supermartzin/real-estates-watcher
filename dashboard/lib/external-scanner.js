import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * Splits a Windows/POSIX command line string into argv tokens, respecting quotes.
 */
export function splitCommandLine(cmdLine) {
  if (!cmdLine || typeof cmdLine !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Extracts the --config / -c argument value from an argv array.
 */
export function extractConfigArg(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' || arg === '-c') {
      return argv[i + 1] ?? null;
    }
    if (arg.startsWith('--config=')) {
      return arg.slice('--config='.length) || null;
    }
    if (arg.startsWith('-c=')) {
      return arg.slice('-c='.length) || null;
    }
  }
  return null;
}

function isWatcherArgv(argv) {
  return argv.some((tok) => /RealEstatesWatcher\.UI\.Console/i.test(tok));
}

function deriveNameFromConfigPath(configPath) {
  const base = path.basename(configPath, path.extname(configPath));
  if (base.toLowerCase() === 'config') {
    const parent = path.basename(path.dirname(configPath));
    if (parent && parent !== '.' && parent !== path.sep) return parent;
  }
  return base || 'external-instance';
}

function scanLinuxProc(excludePids) {
  if (!fs.existsSync('/proc')) return [];
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc', { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number.parseInt(entry.name, 10);
    if (pid === process.pid || excludePids.has(pid)) continue;

    try {
      const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!rawCmd) continue;
      const argv = rawCmd.split('\0').filter(Boolean);
      if (!isWatcherArgv(argv)) continue;

      const rawConfigArg = extractConfigArg(argv);
      if (!rawConfigArg) continue;

      let cwd = null;
      try {
        cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        cwd = null;
      }

      const configPath = path.isAbsolute(rawConfigArg)
        ? path.normalize(rawConfigArg)
        : cwd
          ? path.resolve(cwd, rawConfigArg)
          : rawConfigArg;

      results.push({
        pid,
        configPath,
        cwd,
        name: deriveNameFromConfigPath(configPath),
        commandLine: argv.join(' ')
      });
    } catch {
      // Process may have exited or lack permission; skip quietly
    }
  }

  return results;
}

function scanWindowsProcesses(excludePids) {
  return new Promise((resolve) => {
    const psExe = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const psScript =
      "Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%RealEstatesWatcher.UI.Console%'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress";
    execFile(
      psExe,
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const results = [];
          for (const proc of list) {
            const pid = Number(proc?.ProcessId);
            if (!Number.isInteger(pid) || pid === process.pid || excludePids.has(pid)) continue;
            const argv = splitCommandLine(proc?.CommandLine ?? '');
            if (!isWatcherArgv(argv)) continue;
            const rawConfigArg = extractConfigArg(argv);
            if (!rawConfigArg) continue;

            const configPath = path.normalize(rawConfigArg);
            results.push({
              pid,
              configPath,
              cwd: null,
              name: deriveNameFromConfigPath(configPath),
              commandLine: proc.CommandLine
            });
          }
          resolve(results);
        } catch {
          resolve([]);
        }
      }
    );
  });
}

/**
 * Scans the OS for externally started RealEstatesWatcher.UI.Console processes
 * and extracts their --config / -c file paths.
 */
export async function scanExternalWatcherProcesses(excludePids = new Set()) {
  if (process.platform === 'linux') {
    return scanLinuxProc(excludePids);
  }
  if (process.platform === 'win32') {
    return scanWindowsProcesses(excludePids);
  }
  return [];
}

/**
 * Parses CLI --config / -c arguments and INSTANCE_CONFIGS env var into
 * [{ id, name, configPath }] entries.
 */
export function parseExplicitConfigEntries(argv = [], envValue = '') {
  const rawSpecs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' || arg === '-c') {
      if (argv[i + 1]) {
        rawSpecs.push(argv[i + 1]);
        i += 1;
      }
    } else if (arg.startsWith('--config=')) {
      rawSpecs.push(arg.slice('--config='.length));
    } else if (arg.startsWith('-c=')) {
      rawSpecs.push(arg.slice('-c='.length));
    }
  }

  if (envValue && typeof envValue === 'string') {
    for (const part of envValue.split(/[,\n]+/)) {
      const trimmed = part.trim();
      if (trimmed) rawSpecs.push(trimmed);
    }
  }

  const entries = [];
  const usedNames = new Set();

  for (const spec of rawSpecs) {
    let customName = null;
    let rawPath = spec;
    // Support optional "name=/path/to/config.ini" (avoid splitting Windows drive letters like C:\...)
    const eqIdx = spec.indexOf('=');
    if (eqIdx > 1 && !spec.slice(0, eqIdx).includes(path.sep) && !spec.slice(0, eqIdx).includes('/')) {
      customName = spec.slice(0, eqIdx).trim();
      rawPath = spec.slice(eqIdx + 1).trim();
    }
    if (!rawPath) continue;

    const resolvedPath = path.resolve(rawPath);
    let name = customName || deriveNameFromConfigPath(resolvedPath);
    let candidate = name;
    let suffix = 2;
    while (usedNames.has(candidate)) {
      candidate = `${name}-${suffix++}`;
    }
    usedNames.add(candidate);

    entries.push({
      id: candidate,
      name: candidate,
      configPath: resolvedPath
    });
  }

  return entries;
}

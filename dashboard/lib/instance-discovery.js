import fs from 'node:fs';
import path from 'node:path';
import { parseIniConfig } from './config-parser.js';

/**
 * Discovers watcher instances in instancesDir.
 * Supports:
 *   1. Subdirectories containing config.ini -> id = folder name
 *   2. Top-level *.ini files -> id = filename without .ini
 */
export function discoverInstances(instancesDir) {
  const resolvedDir = path.resolve(instancesDir);
  if (!fs.existsSync(resolvedDir)) {
    return [];
  }

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const discovered = [];
  const seenIds = new Set();

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;

    let id = null;
    let configPath = null;

    if (entry.isDirectory()) {
      const candidate = path.join(resolvedDir, entry.name, 'config.ini');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        id = entry.name;
        configPath = candidate;
      }
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ini')) {
      id = entry.name.slice(0, -4);
      configPath = path.join(resolvedDir, entry.name);
    }

    if (!id || !configPath || seenIds.has(id)) continue;
    seenIds.add(id);

    let config = null;
    let configError = null;
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      config = parseIniConfig(raw);
    } catch (err) {
      configError = err.message;
    }

    discovered.push({
      id,
      name: id,
      configPath,
      config,
      configError
    });
  }

  discovered.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return discovered;
}

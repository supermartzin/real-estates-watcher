import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  splitCommandLine,
  extractConfigArg,
  parseExplicitConfigEntries
} from '../lib/external-scanner.js';

test('splitCommandLine handles quoted paths with spaces', () => {
  const argv = splitCommandLine(
    'dotnet "D:\\My Folder\\RealEstatesWatcher.UI.Console.dll" --config "D:\\My Configs\\Majci 2\\config.ini"'
  );
  assert.deepEqual(argv, [
    'dotnet',
    'D:\\My Folder\\RealEstatesWatcher.UI.Console.dll',
    '--config',
    'D:\\My Configs\\Majci 2\\config.ini'
  ]);
});

test('extractConfigArg supports --config, -c, --config=, and -c=', () => {
  assert.equal(extractConfigArg(['./RealEstatesWatcher.UI.Console', '--config', '/etc/rew/a.ini']), '/etc/rew/a.ini');
  assert.equal(extractConfigArg(['./RealEstatesWatcher.UI.Console', '-c', 'custom.ini']), 'custom.ini');
  assert.equal(extractConfigArg(['./RealEstatesWatcher.UI.Console', '--config=/app/x.ini']), '/app/x.ini');
  assert.equal(extractConfigArg(['./RealEstatesWatcher.UI.Console', '-c=/app/y.ini']), '/app/y.ini');
  assert.equal(extractConfigArg(['./RealEstatesWatcher.UI.Console']), null);
});

test('parseExplicitConfigEntries parses CLI flags and INSTANCE_CONFIGS env var', () => {
  const entries = parseExplicitConfigEntries(
    ['--config', '/tmp/brno/config.ini', '-c', 'prague=/tmp/prague.ini'],
    '/tmp/ostrava.ini, custom=/tmp/zlin/config.ini'
  );
  assert.equal(entries.length, 4);
  assert.equal(entries[0].name, 'brno');
  assert.equal(entries[0].configPath, path.resolve('/tmp/brno/config.ini'));
  assert.equal(entries[1].name, 'prague');
  assert.equal(entries[1].configPath, path.resolve('/tmp/prague.ini'));
  assert.equal(entries[2].name, 'ostrava');
  assert.equal(entries[3].name, 'custom');
});

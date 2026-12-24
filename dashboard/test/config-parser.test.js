import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIniConfig, redactConfig, serializeIniConfig, detectPortalName } from '../lib/config-parser.js';

const SAMPLE_INI = `
[general]
check_interval_minutes=15
start_periodic_check_at=08:30:00
perform_check_on_startup=true
enable_multiple_portal_instances=true

[portals]
0=https://reality.idnes.cz/s/prodej/byty/
; 1=https://www.sreality.cz/hledani/prodej/byty

[email]
enabled=true
from=bot@example.com
to=alice@example.com, bob@example.com
sender_name=Watcher
username=bot@example.com
password=super-secret-pass
smtp_server_host=smtp.example.com
smtp_server_port=587
use_secure_connection=true
skip_initial_notification=false

[file]
enabled=true
main_path=/app/output/ads.txt
separate_new_posts=false
print_format=PlainText

[basic]
price_min=3000000
price_max=7000000
layouts=2+kk, 3+1
floor_area_min=50
floor_area_max=100

[storage]
enabled=true
provider=Sqlite
path=/app/data/brno.db
`;

test('detectPortalName recognizes known portals', () => {
  assert.equal(detectPortalName('https://www.sreality.cz/hledani/prodej/byty'), 'Sreality.cz');
  assert.equal(detectPortalName('https://reality.idnes.cz/s/prodej/byty/'), 'Reality.idnes.cz');
  assert.equal(detectPortalName('https://www.bezrealitky.cz/vypis/prodej'), 'Bezrealitky.cz');
});

test('parseIniConfig parses sections, active and commented portals, and optional sections', () => {
  const cfg = parseIniConfig(SAMPLE_INI);
  assert.equal(cfg.general.check_interval_minutes, 15);
  assert.equal(cfg.general.start_periodic_check_at, '08:30:00');
  assert.equal(cfg.portals.length, 2);
  assert.equal(cfg.portals[0].enabled, true);
  assert.equal(cfg.portals[0].portalName, 'Reality.idnes.cz');
  assert.equal(cfg.portals[1].enabled, false);
  assert.equal(cfg.portals[1].portalName, 'Sreality.cz');
  assert.deepEqual(cfg.email.to, ['alice@example.com', 'bob@example.com']);
  assert.equal(cfg.basic.enabled, true);
  assert.deepEqual(cfg.basic.layouts, ['2+kk', '3+1']);
  assert.equal(cfg.nodejs.enabled, false);
  assert.equal(cfg.storage.enabled, true);
  assert.equal(cfg.storage.provider, 'Sqlite');
});

test('redactConfig hides email password while indicating hasPassword', () => {
  const cfg = parseIniConfig(SAMPLE_INI);
  const redacted = redactConfig(cfg);
  assert.equal(redacted.email.password, '');
  assert.equal(redacted.email.hasPassword, true);
});

test('serializeIniConfig preserves existing password when omitted and omits disabled optional sections', () => {
  const existing = parseIniConfig(SAMPLE_INI);
  const edited = redactConfig(existing);
  edited.general.check_interval_minutes = 20;
  edited.basic.enabled = false;
  edited.portals[1].enabled = true;

  const ini = serializeIniConfig(edited, existing);
  assert.ok(!ini.includes('[basic]'), 'disabled [basic] section should be omitted');
  assert.ok(!ini.includes('[nodejs]'), 'disabled [nodejs] section should be omitted');

  const reparsed = parseIniConfig(ini);
  assert.equal(reparsed.general.check_interval_minutes, 20);
  assert.equal(reparsed.email.password, 'super-secret-pass');
  assert.equal(reparsed.portals.filter((p) => p.enabled).length, 2);
});

test('serializeIniConfig rejects invalid interval or portal URL', () => {
  const existing = parseIniConfig(SAMPLE_INI);
  const badInterval = structuredClone(existing);
  badInterval.general.check_interval_minutes = 0;
  assert.throws(() => serializeIniConfig(badInterval, existing), /check_interval_minutes/);

  const badPortal = structuredClone(existing);
  badPortal.portals = [{ enabled: true, url: 'not-a-url' }];
  assert.throws(() => serializeIniConfig(badPortal, existing), /Invalid portal URL/);

  const badTime = structuredClone(existing);
  badTime.general.start_periodic_check_at = '25:99:00';
  assert.throws(() => serializeIniConfig(badTime, existing), /start_periodic_check_at/);
});

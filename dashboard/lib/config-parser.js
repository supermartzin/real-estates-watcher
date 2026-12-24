import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PORTAL_MATCHERS = [
  { needle: 'bazos.cz', name: 'Bazoš.cz' },
  { needle: 'bezrealitky.cz', name: 'Bezrealitky.cz' },
  { needle: 'bidli.cz', name: 'Bidli.cz' },
  { needle: 'bravis.cz', name: 'Bravis.cz' },
  { needle: 'ceskereality.cz', name: 'České Reality.cz' },
  { needle: 'flatzone.cz', name: 'Flatzone.cz' },
  { needle: 'mmreality.cz', name: 'M&M Reality.cz' },
  { needle: 'realcity.cz', name: 'Realcity.cz' },
  { needle: 'reality.idnes.cz', name: 'Reality.idnes.cz' },
  { needle: 'remax-czech.cz', name: 'RE/MAX.cz' },
  { needle: 'sreality.cz', name: 'Sreality.cz' }
];

export const ALLOWED_LAYOUTS = [
  '1+1', '1+kk', '2+1', '2+kk', '3+1', '3+kk', '4+1', '4+kk', '5+1', '5+kk'
];

export function detectPortalName(url) {
  if (!url || typeof url !== 'string') return 'Unknown';
  const lower = url.toLowerCase();
  for (const matcher of PORTAL_MATCHERS) {
    if (lower.includes(matcher.needle)) {
      return matcher.name;
    }
  }
  try {
    return new URL(url).hostname;
  } catch {
    return 'Unknown';
  }
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return defaultValue;
}

function parseNumberOrNull(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const num = Number(String(value).trim());
  return Number.isFinite(num) ? num : null;
}

function splitCsv(value) {
  if (!value || typeof value !== 'string') return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parses a RealEstatesWatcher config.ini file into a structured object.
 * Matches Microsoft.Extensions.Configuration INI semantics while also
 * capturing commented-out portal URLs so users can toggle them in the UI.
 */
export function parseIniConfig(content) {
  const sections = new Map();
  const portals = [];
  let currentSection = null;

  const lines = String(content ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Comment line: check if it's a commented-out portal URL under [portals]
    if (trimmed.startsWith(';') || trimmed.startsWith('#')) {
      if (currentSection === 'portals') {
        const uncommented = trimmed.replace(/^[;#]+\s*/, '');
        const eqIdx = uncommented.indexOf('=');
        if (eqIdx > 0) {
          const key = uncommented.slice(0, eqIdx).trim();
          const val = uncommented.slice(eqIdx + 1).trim();
          if (/^\d+$/.test(key) && /^https?:\/\//i.test(val)) {
            portals.push({
              key,
              url: val,
              enabled: false,
              portalName: detectPortalName(val)
            });
          }
        }
      }
      continue;
    }

    // Section header
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      currentSection = trimmed.slice(1, -1).trim().toLowerCase();
      if (!sections.has(currentSection)) {
        sections.set(currentSection, new Map());
      }
      continue;
    }

    if (!currentSection) continue;

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }

    sections.get(currentSection).set(key, val);

    if (currentSection === 'portals' && val.length > 0) {
      portals.push({
        key,
        url: val,
        enabled: true,
        portalName: detectPortalName(val)
      });
    }
  }

  const get = (section, key, fallback = '') => {
    const sec = sections.get(section);
    if (!sec || !sec.has(key)) return fallback;
    return sec.get(key);
  };

  const basicSec = sections.get('basic');
  const nodejsSec = sections.get('nodejs');
  const storageSec = sections.get('storage');
  const gcloudSec = sections.get('gcloud');

  return {
    general: {
      check_interval_minutes: parseNumberOrNull(get('general', 'check_interval_minutes')) ?? 10,
      start_periodic_check_at: get('general', 'start_periodic_check_at', ''),
      perform_check_on_startup: parseBool(get('general', 'perform_check_on_startup'), true),
      enable_multiple_portal_instances: parseBool(get('general', 'enable_multiple_portal_instances'), true)
    },
    gcloud: {
      enable_cloud_logging: parseBool(get('gcloud', 'enable_cloud_logging'), false),
      application_id: get('gcloud', 'application_id', ''),
      project_id: get('gcloud', 'project_id', ''),
      service_name: get('gcloud', 'service_name', ''),
      present: Boolean(gcloudSec)
    },
    portals,
    email: {
      enabled: parseBool(get('email', 'enabled'), false),
      from: get('email', 'from', ''),
      to: splitCsv(get('email', 'to', '')),
      cc: splitCsv(get('email', 'cc', '')),
      bcc: splitCsv(get('email', 'bcc', '')),
      sender_name: get('email', 'sender_name', ''),
      username: get('email', 'username', ''),
      password: get('email', 'password', ''),
      smtp_server_host: get('email', 'smtp_server_host', ''),
      smtp_server_port: parseNumberOrNull(get('email', 'smtp_server_port')),
      use_secure_connection: parseBool(get('email', 'use_secure_connection'), true),
      skip_initial_notification: parseBool(get('email', 'skip_initial_notification'), false)
    },
    file: {
      enabled: parseBool(get('file', 'enabled'), false),
      main_path: get('file', 'main_path', ''),
      separate_new_posts: parseBool(get('file', 'separate_new_posts'), false),
      new_posts_path: get('file', 'new_posts_path', ''),
      print_format: get('file', 'print_format', 'PlainText') || 'PlainText'
    },
    basic: {
      enabled: Boolean(basicSec),
      price_min: parseNumberOrNull(get('basic', 'price_min')),
      price_max: parseNumberOrNull(get('basic', 'price_max')),
      layouts: splitCsv(get('basic', 'layouts', '')),
      floor_area_min: parseNumberOrNull(get('basic', 'floor_area_min')),
      floor_area_max: parseNumberOrNull(get('basic', 'floor_area_max'))
    },
    nodejs: {
      enabled: Boolean(nodejsSec),
      path_to_node_executable: get('nodejs', 'path_to_node_executable', ''),
      path_to_script: get('nodejs', 'path_to_script', ''),
      page_scraping_timeout_seconds: parseNumberOrNull(get('nodejs', 'page_scraping_timeout_seconds')) ?? 60,
      path_to_cookies_file: get('nodejs', 'path_to_cookies_file', '')
    },
    storage: {
      enabled: Boolean(storageSec) && parseBool(get('storage', 'enabled'), false),
      provider: get('storage', 'provider', 'Sqlite') || 'Sqlite',
      path: get('storage', 'path', '')
    }
  };
}

/**
 * Removes sensitive secrets before returning configuration to the browser.
 */
export function redactConfig(config) {
  return {
    ...config,
    email: {
      ...config.email,
      password: '',
      hasPassword: Boolean(config.email?.password)
    }
  };
}

function formatBool(value) {
  return value ? 'true' : 'false';
}

function formatNullableNum(value) {
  if (value === null || value === undefined || value === '') return '';
  return String(value);
}

function sanitizeLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Validates and serializes a config object back into INI format.
 * Preserves the existing email password if no new password is provided and clearPassword is not set.
 */
export function serializeIniConfig(input, existingConfig = null) {
  if (!input || typeof input !== 'object') {
    throw new Error('Configuration payload must be an object.');
  }

  const general = input.general ?? {};
  const interval = Number(general.check_interval_minutes);
  if (!Number.isInteger(interval) || interval < 1) {
    throw new Error('general.check_interval_minutes must be an integer >= 1.');
  }

  const startAt = sanitizeLine(general.start_periodic_check_at);
  if (startAt && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(startAt)) {
    throw new Error('general.start_periodic_check_at must be empty or a valid 24h time in HH:mm:ss format (00:00:00–23:59:59).');
  }

  const portals = Array.isArray(input.portals) ? input.portals : [];
  for (const p of portals) {
    const url = sanitizeLine(p?.url);
    if (!url || !/^https?:\/\/\S+$/i.test(url)) {
      throw new Error(`Invalid portal URL: '${url}'. Must start with http:// or https://.`);
    }
  }

  const file = input.file ?? {};
  const printFormat = sanitizeLine(file.print_format) || 'PlainText';
  if (!['plaintext', 'html'].includes(printFormat.toLowerCase())) {
    throw new Error(`Invalid file.print_format '${printFormat}'. Allowed values: PlainText, Html.`);
  }

  const storage = input.storage ?? {};
  const storageProvider = sanitizeLine(storage.provider) || 'Sqlite';
  if (storage.enabled) {
    if (!['sqlite', 'json'].includes(storageProvider.toLowerCase())) {
      throw new Error(`Invalid storage.provider '${storageProvider}'. Allowed values: Sqlite, Json.`);
    }
    if (!sanitizeLine(storage.path)) {
      throw new Error('storage.path is required when storage is enabled.');
    }
  }

  const email = input.email ?? {};
  let resolvedPassword = '';
  if (email.clearPassword) {
    resolvedPassword = '';
  } else if (typeof email.password === 'string' && email.password.length > 0) {
    resolvedPassword = sanitizeLine(email.password);
  } else if (existingConfig?.email?.password) {
    resolvedPassword = existingConfig.email.password;
  }

  const toList = Array.isArray(email.to) ? email.to.map(sanitizeLine).filter(Boolean).join(', ') : sanitizeLine(email.to);
  const ccList = Array.isArray(email.cc) ? email.cc.map(sanitizeLine).filter(Boolean).join(', ') : sanitizeLine(email.cc);
  const bccList = Array.isArray(email.bcc) ? email.bcc.map(sanitizeLine).filter(Boolean).join(', ') : sanitizeLine(email.bcc);

  const lines = [];

  lines.push('[general]');
  lines.push(`check_interval_minutes=${interval}`);
  lines.push(`start_periodic_check_at=${startAt}`);
  lines.push(`perform_check_on_startup=${formatBool(Boolean(general.perform_check_on_startup))}`);
  lines.push(`enable_multiple_portal_instances=${formatBool(Boolean(general.enable_multiple_portal_instances))}`);
  lines.push('');

  const gcloud = input.gcloud ?? {};
  lines.push('[gcloud]');
  lines.push(`enable_cloud_logging=${formatBool(Boolean(gcloud.enable_cloud_logging))}`);
  lines.push(`application_id=${sanitizeLine(gcloud.application_id)}`);
  lines.push(`project_id=${sanitizeLine(gcloud.project_id)}`);
  lines.push(`service_name=${sanitizeLine(gcloud.service_name)}`);
  lines.push('');

  lines.push('[portals]');
  portals.forEach((portal, index) => {
    const url = sanitizeLine(portal.url);
    if (portal.enabled === false) {
      lines.push(`; ${index}=${url}`);
    } else {
      lines.push(`${index}=${url}`);
    }
  });
  lines.push('');

  lines.push('[email]');
  lines.push(`enabled=${formatBool(Boolean(email.enabled))}`);
  lines.push(`from=${sanitizeLine(email.from)}`);
  lines.push(`to=${toList}`);
  lines.push(`cc=${ccList}`);
  lines.push(`bcc=${bccList}`);
  lines.push(`sender_name=${sanitizeLine(email.sender_name)}`);
  lines.push(`username=${sanitizeLine(email.username)}`);
  lines.push(`password=${resolvedPassword}`);
  lines.push(`smtp_server_host=${sanitizeLine(email.smtp_server_host)}`);
  lines.push(`smtp_server_port=${formatNullableNum(email.smtp_server_port)}`);
  lines.push(`use_secure_connection=${formatBool(email.use_secure_connection !== false)}`);
  lines.push(`skip_initial_notification=${formatBool(Boolean(email.skip_initial_notification))}`);
  lines.push('');

  lines.push('[file]');
  lines.push(`enabled=${formatBool(Boolean(file.enabled))}`);
  lines.push(`main_path=${sanitizeLine(file.main_path)}`);
  lines.push(`separate_new_posts=${formatBool(Boolean(file.separate_new_posts))}`);
  lines.push(`new_posts_path=${sanitizeLine(file.new_posts_path)}`);
  lines.push(`print_format=${printFormat}`);
  lines.push('');

  const basic = input.basic ?? {};
  if (basic.enabled) {
    const layouts = Array.isArray(basic.layouts)
      ? basic.layouts.map(sanitizeLine).filter(Boolean).join(', ')
      : sanitizeLine(basic.layouts);
    lines.push('[basic]');
    lines.push(`price_min=${formatNullableNum(basic.price_min)}`);
    lines.push(`price_max=${formatNullableNum(basic.price_max)}`);
    lines.push(`layouts=${layouts}`);
    lines.push(`floor_area_min=${formatNullableNum(basic.floor_area_min)}`);
    lines.push(`floor_area_max=${formatNullableNum(basic.floor_area_max)}`);
    lines.push('');
  }

  const nodejs = input.nodejs ?? {};
  if (nodejs.enabled) {
    const timeout = parseNumberOrNull(nodejs.page_scraping_timeout_seconds);
    if (timeout === null || timeout < 0) {
      throw new Error('nodejs.page_scraping_timeout_seconds must be a number >= 0.');
    }
    lines.push('[nodejs]');
    lines.push(`path_to_node_executable=${sanitizeLine(nodejs.path_to_node_executable)}`);
    lines.push(`path_to_script=${sanitizeLine(nodejs.path_to_script)}`);
    lines.push(`page_scraping_timeout_seconds=${timeout}`);
    lines.push(`path_to_cookies_file=${sanitizeLine(nodejs.path_to_cookies_file)}`);
    lines.push('');
  }

  lines.push('[storage]');
  lines.push(`enabled=${formatBool(Boolean(storage.enabled))}`);
  lines.push(`provider=${storageProvider}`);
  lines.push(`path=${sanitizeLine(storage.path)}`);
  lines.push('');

  return lines.join('\n');
}

export function writeConfigFileAtomically(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

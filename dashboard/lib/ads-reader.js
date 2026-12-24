import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CURRENCY_BY_INT = {
  0: 'CZK',
  1: 'EUR',
  2: 'USD',
  [-1]: 'Other'
};

const LAYOUT_BY_INT = {
  0: '1+1',
  1: '1+kk',
  2: '2+1',
  3: '2+kk',
  4: '3+1',
  5: '3+kk',
  6: '4+1',
  7: '4+kk',
  8: '5+1',
  9: '5+kk',
  [-1]: 'Not specified'
};

const LAYOUT_BY_ENUM_NAME = {
  OnePlusOne: '1+1',
  OnePlusKk: '1+kk',
  TwoPlusOne: '2+1',
  TwoPlusKk: '2+kk',
  ThreePlusOne: '3+1',
  ThreePlusKk: '3+kk',
  FourPlusOne: '4+1',
  FourPlusKk: '4+kk',
  FivePlusOne: '5+1',
  FivePlusKk: '5+kk',
  NotSpecified: 'Not specified'
};

function mapCurrency(raw) {
  if (typeof raw === 'number') return CURRENCY_BY_INT[raw] ?? 'Other';
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return 'Other';
}

function mapLayout(raw) {
  if (typeof raw === 'number') return LAYOUT_BY_INT[raw] ?? 'Not specified';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return LAYOUT_BY_ENUM_NAME[trimmed] ?? (trimmed || 'Not specified');
  }
  return 'Not specified';
}

function parseNum(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(String(value).replace(/\s+/g, ''));
  return Number.isFinite(num) ? num : null;
}

function resolvePath(targetPath, watcherCwd) {
  if (!targetPath) return null;
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(watcherCwd, targetPath);
}

function readFromSqlite(dbPath) {
  if (!fs.existsSync(dbPath)) {
    return { items: [], missing: true };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableCheck = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ad_posts'")
      .get();
    if (!tableCheck) {
      return { items: [], missing: false };
    }

    const rows = db
      .prepare(
        `SELECT
          canonical_url,
          ads_portal_name,
          title,
          text,
          price,
          currency,
          layout,
          floor_area,
          additional_fees,
          price_comment,
          address,
          web_url,
          image_url,
          publish_time_utc,
          first_seen_at_utc
        FROM ad_posts
        ORDER BY first_seen_at_utc DESC`
      )
      .all();

    const items = rows.map((row) => ({
      canonicalUrl: row.canonical_url,
      adsPortalName: row.ads_portal_name,
      title: row.title,
      text: row.text,
      price: parseNum(row.price) ?? 0,
      currency: mapCurrency(row.currency),
      layout: mapLayout(row.layout),
      floorArea: parseNum(row.floor_area),
      additionalFees: parseNum(row.additional_fees),
      priceComment: row.price_comment ?? null,
      address: row.address ?? '',
      webUrl: row.web_url,
      imageUrl: row.image_url ?? null,
      publishTimeUtc: row.publish_time_utc ?? null,
      firstSeenAtUtc: row.first_seen_at_utc ?? null
    }));

    return { items, missing: false };
  } finally {
    db.close();
  }
}

function readFromJsonStore(jsonPath) {
  if (!fs.existsSync(jsonPath)) {
    return { items: [], missing: true };
  }
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const posts = Array.isArray(raw?.posts) ? raw.posts : [];
  const items = posts.map((post) => ({
    canonicalUrl: post.canonicalUrl ?? post.webUrl,
    adsPortalName: post.adsPortalName ?? 'Unknown',
    title: post.title ?? '',
    text: post.text ?? '',
    price: parseNum(post.price) ?? 0,
    currency: mapCurrency(post.currency),
    layout: mapLayout(post.layout),
    floorArea: parseNum(post.floorArea),
    additionalFees: parseNum(post.additionalFees),
    priceComment: post.priceComment ?? null,
    address: post.address ?? '',
    webUrl: post.webUrl ?? '',
    imageUrl: post.imageUrl ?? null,
    publishTimeUtc: post.publishTime ?? null,
    firstSeenAtUtc: post.firstSeenAtUtc ?? null
  }));
  items.sort((a, b) => (Date.parse(b.firstSeenAtUtc ?? '') || 0) - (Date.parse(a.firstSeenAtUtc ?? '') || 0));
  return { items, missing: false };
}

const PLAIN_TEXT_RE = /^\[([^\]]+)\]:\s*(.+?)\s*\|\s*([A-Za-z]+)\s+([\d.,\s]+)\s*\|\s*(.+?)\s*\|\s*URL:\s*(\S+)\s*$/;

function parsePlainTextFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = PLAIN_TEXT_RE.exec(trimmed);
    if (!m) continue;
    items.push({
      canonicalUrl: m[6],
      adsPortalName: m[1].trim(),
      title: m[2].trim(),
      text: '',
      price: parseNum(m[4].replace(',', '.')) ?? 0,
      currency: m[3].trim(),
      layout: m[5].trim(),
      floorArea: null,
      additionalFees: null,
      priceComment: null,
      address: '',
      webUrl: m[6].trim(),
      imageUrl: null,
      publishTimeUtc: null,
      firstSeenAtUtc: null
    });
  }
  return items;
}

function parseHtmlFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const html = fs.readFileSync(filePath, 'utf8');
  const items = [];
  const seen = new Set();
  const linkRe = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(html)) !== null) {
    const url = match[1];
    const label = match[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!label || seen.has(url)) continue;
    seen.add(url);
    let host = 'Unknown';
    try {
      host = new URL(url).hostname;
    } catch {
      // ignore
    }
    items.push({
      canonicalUrl: url,
      adsPortalName: host,
      title: label,
      text: '',
      price: 0,
      currency: 'CZK',
      layout: 'Not specified',
      floorArea: null,
      additionalFees: null,
      priceComment: null,
      address: '',
      webUrl: url,
      imageUrl: null,
      publishTimeUtc: null,
      firstSeenAtUtc: null
    });
  }
  return items;
}

function readFromFileHandler(fileConfig, watcherCwd) {
  const paths = [];
  if (fileConfig.main_path) paths.push(resolvePath(fileConfig.main_path, watcherCwd));
  if (fileConfig.separate_new_posts && fileConfig.new_posts_path) {
    paths.push(resolvePath(fileConfig.new_posts_path, watcherCwd));
  }

  const isHtml = String(fileConfig.print_format ?? '').toLowerCase() === 'html';
  const map = new Map();
  let anyExists = false;

  for (const p of paths) {
    if (!p || !fs.existsSync(p)) continue;
    anyExists = true;
    const parsed = isHtml ? parseHtmlFile(p) : parsePlainTextFile(p);
    for (const item of parsed) {
      map.set(item.webUrl, item);
    }
  }

  return {
    items: [...map.values()].reverse(),
    missing: !anyExists,
    paths
  };
}

export function readAdsForInstance(config, watcherCwd, query = {}) {
  if (!config) {
    return {
      source: 'none',
      sourcePath: null,
      missing: true,
      total: 0,
      totalUnfiltered: 0,
      portals: [],
      layouts: [],
      items: []
    };
  }

  let source = 'none';
  let sourcePath = null;
  let missing = false;
  let allItems = [];
  let error = null;

  try {
    if (config.storage?.enabled && config.storage.path) {
      const provider = String(config.storage.provider ?? '').toLowerCase();
      sourcePath = resolvePath(config.storage.path, watcherCwd);
      if (provider === 'sqlite') {
        source = 'sqlite';
        const res = readFromSqlite(sourcePath);
        allItems = res.items;
        missing = res.missing;
      } else if (provider === 'json') {
        source = 'json';
        const res = readFromJsonStore(sourcePath);
        allItems = res.items;
        missing = res.missing;
      }
    } else if (config.file?.enabled && config.file.main_path) {
      source = 'file';
      const res = readFromFileHandler(config.file, watcherCwd);
      sourcePath = res.paths.join(', ');
      allItems = res.items;
      missing = res.missing;
    }
  } catch (err) {
    error = err.message;
  }

  const portals = [...new Set(allItems.map((i) => i.adsPortalName).filter(Boolean))].sort();
  const layouts = [...new Set(allItems.map((i) => i.layout).filter(Boolean))].sort();

  let filtered = allItems;
  const search = String(query.search ?? '').trim().toLowerCase();
  if (search) {
    filtered = filtered.filter(
      (item) =>
        item.title.toLowerCase().includes(search) ||
        item.address.toLowerCase().includes(search) ||
        item.adsPortalName.toLowerCase().includes(search) ||
        (item.text && item.text.toLowerCase().includes(search))
    );
  }

  if (query.portal) {
    filtered = filtered.filter((item) => item.adsPortalName === query.portal);
  }
  if (query.layout) {
    filtered = filtered.filter((item) => item.layout === query.layout);
  }
  const minPrice = parseNum(query.minPrice);
  if (minPrice !== null) {
    filtered = filtered.filter((item) => item.price >= minPrice);
  }
  const maxPrice = parseNum(query.maxPrice);
  if (maxPrice !== null) {
    filtered = filtered.filter((item) => item.price <= maxPrice);
  }

  const sort = query.sort || 'newest';
  if (sort === 'priceAsc') {
    filtered = [...filtered].sort((a, b) => a.price - b.price);
  } else if (sort === 'priceDesc') {
    filtered = [...filtered].sort((a, b) => b.price - a.price);
  }

  const pageSize = Math.min(200, Math.max(1, Number.parseInt(query.pageSize, 10) || 50));
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const start = (page - 1) * pageSize;
  const paged = filtered.slice(start, start + pageSize);

  return {
    source,
    sourcePath,
    missing,
    error,
    total: filtered.length,
    totalUnfiltered: allItems.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
    portals,
    layouts,
    items: paged
  };
}

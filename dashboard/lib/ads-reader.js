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

const HTML_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'"
};

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|#(\d+));/g, (_, name, num) =>
      num ? String.fromCharCode(Number(num)) : HTML_ENTITIES[name]
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ' '));
}

function parseFormattedNumber(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/\u00A0/g, ' ').replace(/\s+/g, '');
  // Handle European "5 500 000,00" or US "5,500,000.00"
  const normalized =
    cleaned.includes(',') && cleaned.includes('.')
      ? cleaned.replace(/,/g, '')
      : cleaned.includes(',')
        ? cleaned.replace(',', '.')
        : cleaned;
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

function parseHtmlPostCard(cardHtml) {
  const h2Match = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(cardHtml);
  if (!h2Match) return null;

  const webUrl = decodeHtmlEntities(h2Match[1]);
  const title = stripTags(h2Match[2]);

  // Portal badge sits in the <div><span>...</span></div> right before <h2>
  const beforeH2 = cardHtml.slice(0, h2Match.index);
  const portalMatch = /<span[^>]*>([^<]+)<\/span>\s*<\/div>\s*$/i.exec(beforeH2.trim());
  let adsPortalName = portalMatch ? decodeHtmlEntities(portalMatch[1]) : 'Unknown';
  if (adsPortalName === 'Unknown') {
    try {
      adsPortalName = new URL(webUrl).hostname;
    } catch {
      // keep Unknown
    }
  }

  // Image (only when row is displayed)
  let imageUrl = null;
  const imgRowMatch = /<tr[^>]*display:\s*table-row[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i.exec(cardHtml);
  if (imgRowMatch && imgRowMatch[1].trim()) {
    imageUrl = decodeHtmlEntities(imgRowMatch[1]);
  }

  // Price & additional fees (first price div vs price-comment div)
  let price = 0;
  let currency = 'CZK';
  let additionalFees = null;
  let priceComment = null;

  const priceBlockMatch = /<div style="display:\s*(block|none);\s*margin:\s*0 0 18px;">\s*<span[^>]*>([\s\S]*?)<\/span>\s*<span style="display:\s*(inline-block|none);[^"]*">([\s\S]*?)<\/span>\s*<\/div>\s*<div style="display:\s*(block|none);\s*margin:\s*0 0 18px;">\s*<span[^>]*>([\s\S]*?)<\/span>\s*<\/div>/i.exec(
    cardHtml
  );
  if (priceBlockMatch) {
    const priceVisible = priceBlockMatch[1].toLowerCase() === 'block';
    const priceText = stripTags(priceBlockMatch[2]);
    const feesVisible = priceBlockMatch[3].toLowerCase() === 'inline-block';
    const feesText = stripTags(priceBlockMatch[4]);
    const commentVisible = priceBlockMatch[5].toLowerCase() === 'block';
    const commentText = stripTags(priceBlockMatch[6]);

    if (priceVisible && priceText) {
      const m = /^([\d\s.,]+)\s*([A-Za-z]+)?$/.exec(priceText);
      if (m) {
        price = parseFormattedNumber(m[1]) ?? 0;
        if (m[2]) currency = m[2].trim();
      }
    }
    if (feesVisible && feesText) {
      const m = /([\d\s.,]+)/.exec(feesText);
      if (m) additionalFees = parseFormattedNumber(m[1]);
    }
    if (commentVisible && commentText && commentText !== '-') {
      priceComment = commentText;
    }
  }

  // Floor area (Výmera) & Layout (Dispozícia)
  let floorArea = null;
  const areaMatch = /Výmera<\/div>\s*<div[^>]*>([\s\S]*?)<\/div>/i.exec(cardHtml);
  if (areaMatch) {
    const rawArea = stripTags(areaMatch[1]);
    if (rawArea && rawArea !== '-') {
      const m = /([\d\s.,]+)/.exec(rawArea);
      if (m) floorArea = parseFormattedNumber(m[1]);
    }
  }

  let layout = 'Not specified';
  const layoutMatch = /Dispozícia<\/div>\s*<div[^>]*>([\s\S]*?)<\/div>/i.exec(cardHtml);
  if (layoutMatch) {
    const rawLayout = stripTags(layoutMatch[1]);
    if (rawLayout && rawLayout !== '-') layout = rawLayout;
  }

  // Address (Adresa)
  let address = '';
  const addressMatch = /Adresa<\/div>\s*<div[^>]*>([\s\S]*?)<\/div>/i.exec(cardHtml);
  if (addressMatch) {
    address = stripTags(addressMatch[1]);
  }

  // Optional description text
  let text = '';
  const textMatch = /<div style="display:\s*block;\s*margin-top:\s*18px;[^"]*">([\s\S]*?)<\/div>/i.exec(cardHtml);
  if (textMatch) {
    text = stripTags(textMatch[1]);
  }

  return {
    canonicalUrl: webUrl,
    adsPortalName,
    title,
    text,
    price,
    currency,
    layout,
    floorArea,
    additionalFees,
    priceComment,
    address,
    webUrl,
    imageUrl,
    publishTimeUtc: null,
    firstSeenAtUtc: null
  };
}

function parseHtmlFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const html = fs.readFileSync(filePath, 'utf8');
  const items = [];
  const seen = new Set();

  // Split by the outer post card table from CommonHtmlTemplateElements.Post
  const cardParts = html.split(/(?=<table[^>]*border-radius:\s*18px)/i);
  for (const part of cardParts) {
    if (!part.includes('card-padding')) continue;
    const item = parseHtmlPostCard(part);
    if (item && !seen.has(item.webUrl)) {
      seen.add(item.webUrl);
      items.push(item);
    }
  }

  // Fallback for older/custom HTML formats (excluding map links)
  if (items.length === 0) {
    const linkRe = /<a([^>]+)href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRe.exec(html)) !== null) {
      const attrs = match[1];
      const url = decodeHtmlEntities(match[2]);
      const label = stripTags(match[3]);
      if (!label || seen.has(url)) continue;
      if (/class="[^"]*map-link/i.test(attrs)) continue;
      if (/^https?:\/\/(www\.google\.com\/maps|mapy\.com|maps\.apple\.com)/i.test(url)) continue;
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

  const portals = [...new Set(allItems.map((i) => i.adsPortalName).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const layouts = [...new Set(allItems.map((i) => i.layout).filter(Boolean))].sort((a, b) => a.localeCompare(b));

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

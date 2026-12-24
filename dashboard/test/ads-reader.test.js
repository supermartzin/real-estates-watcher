import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readAdsForInstance } from '../lib/ads-reader.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rew-ads-test-'));
}

test('readAdsForInstance reads SQLite ad_posts table with filtering and enum mapping', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'ad-posts.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE ad_posts (
        canonical_url TEXT PRIMARY KEY,
        ads_portal_name TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        price TEXT NOT NULL,
        currency INTEGER NOT NULL,
        layout INTEGER NOT NULL,
        floor_area TEXT NULL,
        additional_fees TEXT NULL,
        price_comment TEXT NULL,
        address TEXT NOT NULL,
        web_url TEXT NOT NULL,
        image_url TEXT NULL,
        publish_time_utc TEXT NULL,
        first_seen_at_utc TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO ad_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'https://sreality.cz/detail/1',
      'Sreality.cz',
      'Prodej bytu 2+kk 54 m2',
      'Nice flat',
      '5500000',
      0, // CZK
      3, // 2+kk
      '54',
      null,
      null,
      'Brno-střed',
      'https://sreality.cz/detail/1',
      'https://img.sreality.cz/1.jpg',
      null,
      '2026-12-24T10:00:00.000Z'
    );
    db.prepare(
      `INSERT INTO ad_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'https://reality.idnes.cz/detail/2',
      'Reality.idnes.cz',
      'Prodej bytu 3+1 78 m2',
      'Big flat',
      '7200000',
      0, // CZK
      4, // 3+1
      '78',
      null,
      null,
      'Brno-Královo Pole',
      'https://reality.idnes.cz/detail/2',
      null,
      null,
      '2026-12-24T11:00:00.000Z'
    );
    db.close();

    const cfg = { storage: { enabled: true, provider: 'Sqlite', path: 'ad-posts.db' }, file: { enabled: false } };
    const all = readAdsForInstance(cfg, dir, {});
    assert.equal(all.source, 'sqlite');
    assert.equal(all.total, 2);
    assert.equal(all.items[0].adsPortalName, 'Reality.idnes.cz'); // newest first
    assert.equal(all.items[0].layout, '3+1');
    assert.equal(all.items[1].currency, 'CZK');
    assert.equal(all.items[1].layout, '2+kk');

    const filtered = readAdsForInstance(cfg, dir, { portal: 'Sreality.cz', maxPrice: '6000000' });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.items[0].title, 'Prodej bytu 2+kk 54 m2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAdsForInstance reads JSON v1 store', () => {
  const dir = makeTempDir();
  try {
    const jsonPath = path.join(dir, 'ads.json');
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        version: 1,
        posts: [
          {
            canonicalUrl: 'https://bazos.cz/1',
            firstSeenAtUtc: '2026-12-24T12:00:00Z',
            adsPortalName: 'Bazoš.cz',
            title: 'Byt 1+kk',
            text: '',
            price: 3100000,
            address: 'Praha',
            webUrl: 'https://bazos.cz/1',
            currency: 'CZK',
            layout: 'OnePlusKk'
          }
        ]
      }),
      'utf8'
    );

    const cfg = { storage: { enabled: true, provider: 'Json', path: 'ads.json' }, file: { enabled: false } };
    const res = readAdsForInstance(cfg, dir, {});
    assert.equal(res.source, 'json');
    assert.equal(res.total, 1);
    assert.equal(res.items[0].layout, '1+kk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readAdsForInstance falls back to PlainText [file] output', () => {
  const dir = makeTempDir();
  try {
    const txtPath = path.join(dir, 'ads.txt');
    fs.writeFileSync(
      txtPath,
      '[Sreality.cz]: Prodej bytu 2+kk | CZK 4900000 | 2+kk | URL: https://sreality.cz/detail/99\n',
      'utf8'
    );

    const cfg = {
      storage: { enabled: false },
      file: { enabled: true, main_path: 'ads.txt', separate_new_posts: false, print_format: 'PlainText' }
    };
    const res = readAdsForInstance(cfg, dir, {});
    assert.equal(res.source, 'file');
    assert.equal(res.total, 1);
    assert.equal(res.items[0].adsPortalName, 'Sreality.cz');
    assert.equal(res.items[0].price, 4900000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

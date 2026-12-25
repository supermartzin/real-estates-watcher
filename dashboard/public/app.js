const ALLOWED_LAYOUTS = [
  '1+1', '1+kk', '2+1', '2+kk', '3+1', '3+kk', '4+1', '4+kk', '5+1', '5+kk'
];

const state = {
  instances: [],
  selectedId: null,
  activeTab: 'stats',
  stats: null,
  ads: null,
  adsPage: 1,
  config: null,
  configPath: '',
  logs: []
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function parseWatcherUtcTime(raw) {
  if (!raw) return null;
  // Already ISO with timezone
  if (/Z$|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // US format from .NET invariant/en-US: MM/dd/yyyy HH:mm:ss
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(raw.trim());
  if (m) {
    return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]));
  }
  // EU format: dd.MM.yyyy HH:mm:ss
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(raw.trim());
  if (m) {
    return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]));
  }
  const fallback = new Date(raw);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function formatRelativePast(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${min % 60}m ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ${hr % 24}h ago`;
}

function formatCountdown(targetDate) {
  if (!targetDate) return null;
  const diffSec = Math.floor((targetDate.getTime() - Date.now()) / 1000);
  if (diffSec <= 0) return 'due now';
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hrs > 0) return `in ${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  if (mins > 0) return `in ${mins}m ${String(secs).padStart(2, '0')}s`;
  return `in ${secs}s`;
}

function formatDuration(ms) {
  if (!ms || ms < 1000) return `${ms ?? 0} ms`;
  const sec = (ms / 1000).toFixed(1);
  return `${sec} s`;
}

function formatPrice(price, currency) {
  if (!price) return 'Price on request';
  const formatted = new Intl.NumberFormat('cs-CZ').format(price);
  return `${formatted} ${currency || ''}`.trim();
}

function showToast(message, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');

  const text = document.createElement('span');
  text.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.textContent = '×';

  let timer = null;
  const dismiss = () => {
    if (timer) clearTimeout(timer);
    el.remove();
  };

  el.addEventListener('click', dismiss);
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dismiss();
  });

  el.append(text, closeBtn);
  container.appendChild(el);
  timer = setTimeout(dismiss, type === 'error' ? 6000 : 4000);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ---------- Sidebar & Global ----------

function renderGlobalStats() {
  const running = state.instances.filter(
    (i) => i.status === 'running' || i.status === 'starting' || i.status === 'external'
  ).length;
  const total = state.instances.length;
  $('globalStats').innerHTML = `<span class="pill ${running > 0 ? 'pill-primary' : 'pill-muted'}">${running} / ${total} running</span>`;
  $('instanceCount').textContent = String(total);
}

function renderInstanceList() {
  renderGlobalStats();
  const container = $('instanceList');
  if (state.instances.length === 0) {
    container.innerHTML = `<div class="empty-state">No instances yet.<br/>Click <strong>+ Add</strong> above to create one or import a <code>.ini</code> file.</div>`;
    return;
  }

  container.innerHTML = state.instances
    .map((inst) => {
      const isOn = inst.status === 'running' || inst.status === 'starting' || inst.status === 'external';
      const isSelected = inst.id === state.selectedId;
      const lastTotal = inst.lastRun ? `${inst.lastRun.totalDownloaded} ads last run` : 'No runs yet';
      return `
        <div class="instance-card ${isSelected ? 'selected' : ''}" data-id="${escapeHtml(inst.id)}">
          <div class="instance-card-top">
            <span class="instance-name" title="${escapeHtml(inst.name)}">${escapeHtml(inst.name)}</span>
            <label class="switch" title="${isOn ? 'Stop instance' : 'Start instance'}">
              <input type="checkbox" class="instance-toggle" data-id="${escapeHtml(inst.id)}" ${isOn ? 'checked' : ''} ${inst.status === 'stopping' ? 'disabled' : ''} />
              <span class="slider"></span>
            </label>
          </div>
          <div class="instance-card-meta">
            <span class="status-badge status-${escapeHtml(inst.status)}">${escapeHtml(inst.status)}</span>
            <span>${inst.activePortalsCount} portal(s)</span>
            <span>• ${escapeHtml(lastTotal)}</span>
            ${inst.configDirty ? '<span class="pill pill-warn">Restart needed</span>' : ''}
          </div>
          <div class="instance-card-timing">
            <span>Last: <strong>${escapeHtml(inst.lastRun ? formatRelativePast(inst.lastRun.finishedAt || inst.lastRun.startedAt) || 'done' : '—')}</strong></span>
            <span class="timing-next">Next: <strong>${escapeHtml(
              inst.status === 'running' || inst.status === 'starting'
                ? (formatCountdown(parseWatcherUtcTime(inst.nextCheckAt)) || (inst.status === 'starting' ? 'running…' : '—'))
                : 'paused'
            )}</strong></span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.instance-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.switch')) return;
      void selectInstance(card.dataset.id);
    });
  });

  container.querySelectorAll('.instance-toggle').forEach((toggle) => {
    toggle.addEventListener('change', async (e) => {
      e.stopPropagation();
      const id = toggle.dataset.id;
      const wantStart = toggle.checked;
      toggle.disabled = true;
      try {
        await api(`/api/instances/${encodeURIComponent(id)}/${wantStart ? 'start' : 'stop'}`, { method: 'POST' });
        showToast(`${wantStart ? 'Started' : 'Stopped'} ${id}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        toggle.checked = !wantStart;
      } finally {
        toggle.disabled = false;
      }
    });
  });
}

// ---------- Instance Detail Header ----------

function getSelectedInstance() {
  return state.instances.find((i) => i.id === state.selectedId) ?? null;
}

function renderDetailHeader() {
  const inst = getSelectedInstance();
  if (!inst) {
    $('emptySelection').classList.remove('hidden');
    $('instanceDetail').classList.add('hidden');
    return;
  }

  $('emptySelection').classList.add('hidden');
  $('instanceDetail').classList.remove('hidden');

  $('detailName').textContent = inst.name;
  const badge = $('detailStatus');
  badge.textContent = inst.status;
  badge.className = `status-badge status-${inst.status}`;

  $('detailDirtyBadge').classList.toggle('hidden', !inst.configDirty);

  const metaParts = [
    inst.pid ? `PID: ${inst.pid}` : null,
    inst.checkIntervalMinutes ? `Interval: ${inst.checkIntervalMinutes} min` : null,
    `${inst.activePortalsCount} active / ${inst.totalPortalsCount} total portals`,
    inst.startedAt && (inst.status === 'running' || inst.status === 'starting')
      ? `Started: ${formatDateTime(inst.startedAt)}`
      : null
  ].filter(Boolean);
  $('detailMeta').innerHTML = metaParts.map((p) => `<span>${escapeHtml(p)}</span>`).join('');

  renderRunScheduleStrip(inst);

  const extBanner = $('detailExternalBanner');
  if (inst.isExternal) {
    extBanner.textContent = `Running externally (PID ${inst.externalPid}) — config loaded from its --config argument. Click "Adopt" to restart it under dashboard control for live logs & run statistics.`;
    extBanner.classList.remove('hidden');
  } else {
    extBanner.classList.add('hidden');
  }

  const errMsg = inst.configError || inst.lastError;
  const errEl = $('detailError');
  if (errMsg) {
    errEl.textContent = errMsg;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  const isRunning = inst.status === 'running' || inst.status === 'starting';
  const isExternal = Boolean(inst.isExternal);
  $('btnAdopt').classList.toggle('hidden', !isExternal);
  $('btnStart').disabled = isRunning || isExternal || inst.status === 'stopping';
  $('btnExportAndStop').classList.toggle('hidden', !isRunning || !inst.storageEnabled);
  $('btnStop').disabled = !isRunning && !isExternal;
  $('btnRestart').disabled = !isRunning && !isExternal;
  $('btnUnregister').classList.toggle('hidden', inst.source !== 'registered');
  $('btnSaveAndRestart').classList.toggle('hidden', !isRunning);
  $('btnAdsExportDb').disabled = !inst.storageEnabled;
  $('btnAdsImportDb').disabled = !inst.storageEnabled;
}

function renderRunScheduleStrip(inst) {
  const strip = $('runScheduleStrip');
  if (!strip || !inst) return;

  const lastRun = inst.lastRun;
  const lastTs = lastRun ? lastRun.finishedAt || lastRun.startedAt : null;
  const lastRel = lastTs ? formatRelativePast(lastTs) : null;
  const lastPrimary = lastRun
    ? `${lastRel || 'Completed'} <span class="pill pill-muted">${escapeHtml(lastRun.type)} • ${lastRun.totalDownloaded} ads</span>`
    : '<span class="muted">No runs recorded yet</span>';
  const lastSub = lastTs
    ? `${formatDateTime(lastTs)} (${formatDuration(lastRun.durationMs)} • ${lastRun.newPostsProcessed ?? 0} new)`
    : 'Start the instance to run an initial check';

  const isRunning = inst.status === 'running' || inst.status === 'starting';
  const nextDate = parseWatcherUtcTime(inst.nextCheckAt);
  const countdown = nextDate ? formatCountdown(nextDate) : null;

  let nextPrimary = '<span class="muted">Paused</span>';
  let nextSub = inst.checkIntervalMinutes
    ? `Scheduled every ${inst.checkIntervalMinutes} min when running`
    : 'Instance is not running';

  if (inst.isExternal) {
    nextPrimary = '<span class="muted">Running externally</span>';
    nextSub = 'Adopt instance to track live next-run countdown';
  } else if (isRunning) {
    if (countdown) {
      nextPrimary = `<span class="schedule-countdown">${escapeHtml(countdown)}</span>`;
      nextSub = nextDate ? `At ${formatDateTime(nextDate.toISOString())}` : `Scheduled at ${inst.nextCheckAt}`;
    } else if (inst.nextCheckAt) {
      nextPrimary = `<span class="schedule-countdown">${escapeHtml(inst.nextCheckAt)}</span>`;
      nextSub = `Every ${inst.checkIntervalMinutes ?? '—'} min`;
    } else {
      nextPrimary = '<span class="schedule-countdown">Check in progress…</span>';
      nextSub = 'Next schedule will appear when current check finishes';
    }
  }

  strip.innerHTML = `
    <div class="schedule-box schedule-last">
      <div class="schedule-label">Last Run</div>
      <div class="schedule-primary">${lastPrimary}</div>
      <div class="schedule-sub">${escapeHtml(lastSub)}</div>
    </div>
    <div class="schedule-box schedule-next ${isRunning ? '' : 'is-stopped'}">
      <div class="schedule-label">Next Run</div>
      <div class="schedule-primary">${nextPrimary}</div>
      <div class="schedule-sub">${escapeHtml(nextSub)}</div>
    </div>
  `;
}

// ---------- Tab 1: Stats ----------

async function loadStats() {
  if (!state.selectedId) return;
  try {
    state.stats = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/stats?limit=100`);
    renderStats();
  } catch (err) {
    showToast(`Failed to load stats: ${err.message}`, 'error');
  }
}

function renderStats() {
  const stats = state.stats;
  if (!stats) return;

  const lastTotal = stats.lastRun ? stats.lastRun.totalDownloaded : '—';
  $('statsKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Total Runs Recorded</div><div class="kpi-value">${stats.totalRuns}</div></div>
    <div class="kpi-card"><div class="kpi-label">Last Run Downloaded</div><div class="kpi-value">${lastTotal}</div></div>
    <div class="kpi-card"><div class="kpi-label">Avg Downloaded / Run</div><div class="kpi-value">${stats.avgDownloadedPerRun}</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Portal Errors</div><div class="kpi-value" style="color:${stats.totalErrors > 0 ? '#f87171' : 'inherit'}">${stats.totalErrors}</div></div>
  `;

  const portalContainer = $('portalStatsContainer');
  if (!stats.byPortal || stats.byPortal.length === 0) {
    portalContainer.innerHTML = `<div class="empty-state">No portal run statistics recorded yet. Start the instance to collect run metrics from its output.</div>`;
  } else {
    portalContainer.innerHTML = stats.byPortal
      .map((p) => {
        const maxVal = Math.max(1, ...p.history.map((h) => h.count));
        const bars = p.history
          .map((h) => {
            const pct = Math.max(8, Math.round((h.count / maxVal) * 100));
            const title = `${formatDateTime(h.timestamp)}: ${h.count} ads${h.errors ? ` (${h.errors} error)` : ''}`;
            return `<div class="spark-bar ${h.errors ? 'has-error' : ''}" style="height:${pct}%" title="${escapeHtml(title)}"></div>`;
          })
          .join('');
        return `
          <div class="portal-stat-card">
            <div class="portal-stat-top">
              <span class="portal-stat-name">${escapeHtml(p.portalName)}</span>
              <span class="pill ${p.errorCount > 0 ? 'pill-danger' : 'pill-primary'}">Last: ${p.lastCount}</span>
            </div>
            <div class="portal-stat-numbers">
              <span>Avg: <strong>${p.avgCount}</strong></span>
              <span>Min: <strong>${p.minCount}</strong></span>
              <span>Max: <strong>${p.maxCount}</strong></span>
              <span>Runs: <strong>${p.runsCount}</strong></span>
              ${p.errorCount > 0 ? `<span style="color:#f87171">Errors: <strong>${p.errorCount}</strong></span>` : ''}
            </div>
            <div class="sparkline">${bars}</div>
          </div>
        `;
      })
      .join('');
  }

  $('runHistoryCount').textContent = `Showing ${stats.runs.length} of ${stats.totalRuns} runs`;
  const tbody = $('runHistoryBody');
  if (stats.runs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No completed runs yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = stats.runs
    .map((run) => {
      const portalChips = Object.entries(run.portals ?? {})
        .map(([name, info]) => {
          const hasErr = (info.errors?.length ?? 0) > 0;
          const multi = info.scrapes?.length > 1 ? ` (${info.scrapes.join('+')})` : '';
          return `<span class="portal-chip ${hasErr ? 'chip-error' : ''}">${escapeHtml(name)}: <strong>${info.count}</strong>${escapeHtml(multi)}</span>`;
        })
        .join('');
      const errCount = run.errors?.length ?? 0;
      return `
        <tr>
          <td>${escapeHtml(formatDateTime(run.finishedAt || run.startedAt))}</td>
          <td><span class="pill pill-muted">${escapeHtml(run.type)}</span></td>
          <td>${escapeHtml(formatDuration(run.durationMs))}</td>
          <td><div class="portal-chips">${portalChips || '<span class="muted">—</span>'}</div></td>
          <td><strong>${run.totalDownloaded}</strong></td>
          <td>${run.newPostsProcessed ?? 0}</td>
          <td>${errCount > 0 ? `<span class="pill pill-danger">${errCount}</span>` : '<span class="muted">0</span>'}</td>
        </tr>
      `;
    })
    .join('');
}

// ---------- Tab 2: Downloaded Ads ----------

async function loadAds(resetPage = false) {
  if (!state.selectedId) return;
  if (resetPage) state.adsPage = 1;

  const params = new URLSearchParams({
    page: String(state.adsPage),
    pageSize: '30',
    sort: $('adsSort').value
  });
  if ($('adsSearch').value.trim()) params.set('search', $('adsSearch').value.trim());
  if ($('adsPortalFilter').value) params.set('portal', $('adsPortalFilter').value);
  if ($('adsLayoutFilter').value) params.set('layout', $('adsLayoutFilter').value);
  if ($('adsMinPrice').value) params.set('minPrice', $('adsMinPrice').value);
  if ($('adsMaxPrice').value) params.set('maxPrice', $('adsMaxPrice').value);

  try {
    state.ads = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/ads?${params}`);
    renderAds();
  } catch (err) {
    showToast(`Failed to load ads: ${err.message}`, 'error');
  }
}

function syncSelectOptions(selectEl, values, placeholder) {
  const current = selectEl.value;
  selectEl.innerHTML = `<option value="">${placeholder}</option>` + values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join('');
  if (values.includes(current)) selectEl.value = current;
}

function renderAds() {
  const ads = state.ads;
  if (!ads) return;

  syncSelectOptions($('adsPortalFilter'), ads.portals ?? [], 'All portals');
  syncSelectOptions($('adsLayoutFilter'), ads.layouts ?? [], 'All layouts');

  const sourceLabel =
    ads.source === 'none'
      ? 'No storage or file handler enabled in config.ini'
      : `Source: ${ads.source.toUpperCase()} (${ads.sourcePath || ''})${ads.missing ? ' — file not created yet' : ''}`;
  $('adsMetaBar').innerHTML = `
    <span>${escapeHtml(sourceLabel)}</span>
    <span>Showing ${ads.items.length} of ${ads.total} matching ads (${ads.totalUnfiltered} total)</span>
  `;

  const list = $('adsList');
  if (ads.error) {
    list.innerHTML = `<div class="error-banner">${escapeHtml(ads.error)}</div>`;
  } else if (ads.items.length === 0) {
    list.innerHTML = `<div class="empty-state">No downloaded ads found for the current filters.</div>`;
  } else {
    list.innerHTML = ads.items
      .map((ad) => {
        const thumb = ad.imageUrl
          ? `<div class="ad-thumb-wrap"><img class="ad-thumb" src="${escapeHtml(ad.imageUrl)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ad-thumb-placeholder',textContent:'No image'}))" /></div>`
          : `<div class="ad-thumb-wrap"><span class="ad-thumb-placeholder">No image</span></div>`;
        const area = ad.floorArea ? `${ad.floorArea} m²` : null;
        const fees = ad.additionalFees ? `+ ${formatPrice(ad.additionalFees, ad.currency)} fees` : null;
        return `
          <article class="ad-card">
            ${thumb}
            <div class="ad-body">
              <div class="ad-top">
                <span class="pill pill-primary">${escapeHtml(ad.adsPortalName)}</span>
                <span class="ad-price">${escapeHtml(formatPrice(ad.price, ad.currency))}</span>
              </div>
              <a class="ad-title" href="${escapeHtml(ad.webUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ad.title || ad.webUrl)}</a>
              <div class="ad-details">
                ${ad.layout ? `<span>${escapeHtml(ad.layout)}</span>` : ''}
                ${area ? `<span>• ${escapeHtml(area)}</span>` : ''}
                ${fees ? `<span>• ${escapeHtml(fees)}</span>` : ''}
                ${ad.priceComment ? `<span>• ${escapeHtml(ad.priceComment)}</span>` : ''}
              </div>
              ${ad.address ? `<div class="ad-address">📍 ${escapeHtml(ad.address)}</div>` : ''}
              ${ad.firstSeenAtUtc ? `<div class="muted" style="font-size:11px;margin-top:auto">Seen: ${escapeHtml(formatDateTime(ad.firstSeenAtUtc))}</div>` : ''}
            </div>
          </article>
        `;
      })
      .join('');
  }

  $('adsPagination').innerHTML =
    ads.totalPages > 1
      ? `
        <button class="btn btn-secondary btn-sm" id="btnAdsPrev" ${ads.page <= 1 ? 'disabled' : ''}>Previous</button>
        <span class="muted">Page ${ads.page} of ${ads.totalPages}</span>
        <button class="btn btn-secondary btn-sm" id="btnAdsNext" ${ads.page >= ads.totalPages ? 'disabled' : ''}>Next</button>
      `
      : '';

  $('btnAdsPrev')?.addEventListener('click', () => {
    state.adsPage = Math.max(1, state.adsPage - 1);
    void loadAds(false);
  });
  $('btnAdsNext')?.addEventListener('click', () => {
    state.adsPage = Math.min(ads.totalPages, state.adsPage + 1);
    void loadAds(false);
  });
}

// ---------- Tab 3: Configuration Editor ----------

async function loadConfig() {
  if (!state.selectedId) return;
  try {
    const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/config`);
    state.config = res.config;
    state.configPath = res.configPath;
    renderConfigForm();
  } catch (err) {
    showToast(`Failed to load config: ${err.message}`, 'error');
  }
}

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

function detectPortalNameClient(url) {
  if (!url) return 'New';
  const lower = url.toLowerCase();
  for (const m of PORTAL_MATCHERS) {
    if (lower.includes(m.needle)) return m.name;
  }
  try {
    return new URL(url).hostname;
  } catch {
    return 'Custom';
  }
}

function createPortalEditorItem({ url = '', enabled = true, portalName = '' } = {}) {
  const item = document.createElement('div');
  item.className = 'portal-editor-item';
  const badge = portalName || detectPortalNameClient(url);
  item.innerHTML = `
    <div class="portal-editor-row">
      <input type="checkbox" class="portal-enabled" ${enabled !== false ? 'checked' : ''} title="Enable or comment out portal" />
      <span class="pill pill-muted portal-badge">${escapeHtml(badge)}</span>
      <input type="text" class="portal-url" value="${escapeHtml(url)}" placeholder="https://www.sreality.cz/..." />
      <button type="button" class="btn btn-ghost btn-sm portal-remove">Remove</button>
    </div>
    <span class="field-error portal-error hidden"></span>
  `;
  item.querySelector('.portal-remove').addEventListener('click', () => {
    item.remove();
    validateConfigForm();
  });
  return item;
}

function renderPortalRows(portals) {
  const list = $('portalEditorList');
  if (!list) return;
  const frag = document.createDocumentFragment();
  for (const p of portals) {
    frag.appendChild(createPortalEditorItem(p));
  }
  list.replaceChildren(frag);
}

function renderConfigForm() {
  const cfg = state.config;
  $('configPathBar').innerHTML = state.configPath
    ? `<span>File: ${escapeHtml(state.configPath)}</span><span class="config-req-legend"><span class="req-star">*</span> Required (for enabled sections)</span>`
    : `<span class="config-req-legend"><span class="req-star">*</span> Required (for enabled sections)</span>`;
  const form = $('configForm');
  if (!cfg) {
    form.innerHTML = `<div class="empty-state">Configuration could not be parsed.</div>`;
    return;
  }

  const selectedLayouts = new Set((cfg.basic?.layouts ?? []).map((l) => l.toLowerCase()));

  form.innerHTML = `
    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>General &amp; Schedule</h3>
          <code class="ini-section-tag">[general]</code>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="cfg_interval">Check interval (minutes)<span class="req-star" aria-hidden="true">*</span></label>
          <input type="number" id="cfg_interval" min="1" value="${escapeHtml(cfg.general.check_interval_minutes)}" />
        </div>
        <div class="field">
          <label for="cfg_start_at" title="Optional exact time of day in 24h HH:mm:ss format">Start periodic check at</label>
          <input type="text" id="cfg_start_at" value="${escapeHtml(cfg.general.start_periodic_check_at)}" placeholder="HH:mm:ss (optional)" />
        </div>
        <div class="field field-checkbox">
          <input type="checkbox" id="cfg_startup" ${cfg.general.perform_check_on_startup ? 'checked' : ''} />
          <label for="cfg_startup">Perform check on startup</label>
        </div>
        <div class="field field-checkbox">
          <input type="checkbox" id="cfg_multi" ${cfg.general.enable_multiple_portal_instances ? 'checked' : ''} />
          <label for="cfg_multi">Allow multiple URLs per portal</label>
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Watched Portals<span class="req-star" aria-hidden="true">*</span></h3>
          <code class="ini-section-tag">[portals]</code>
        </div>
        <div class="portal-header-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btnToggleBulkPortals">+ Bulk Add URLs</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btnAddPortal">+ Add Portal URL</button>
        </div>
      </div>
      <div class="bulk-portals-box hidden" id="bulkPortalsBox">
        <textarea id="bulkPortalsInput" placeholder="Paste one URL per line (optional: prefix with ; to add disabled)&#10;https://reality.idnes.cz/s/prodej/byty/&#10;https://www.sreality.cz/hledani/prodej/byty"></textarea>
        <div class="bulk-portals-footer">
          <span class="muted" id="bulkPortalsStatus">Enter one URL per line.</span>
          <div class="bulk-portals-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="btnCancelBulkPortals">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnApplyBulkPortals" disabled>Add URLs</button>
          </div>
        </div>
      </div>
      <div class="portal-editor-list" id="portalEditorList"></div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Basic Filter</h3>
          <code class="ini-section-tag">[basic]</code>
        </div>
        <label class="checkbox-inline"><input type="checkbox" id="cfg_basic_enabled" ${cfg.basic.enabled ? 'checked' : ''} /> Enabled</label>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cfg_price_min">Min price</label><input type="number" id="cfg_price_min" value="${escapeHtml(cfg.basic.price_min ?? '')}" /></div>
        <div class="field"><label for="cfg_price_max">Max price</label><input type="number" id="cfg_price_max" value="${escapeHtml(cfg.basic.price_max ?? '')}" /></div>
        <div class="field"><label for="cfg_area_min">Min floor area (m²)</label><input type="number" id="cfg_area_min" value="${escapeHtml(cfg.basic.floor_area_min ?? '')}" /></div>
        <div class="field"><label for="cfg_area_max">Max floor area (m²)</label><input type="number" id="cfg_area_max" value="${escapeHtml(cfg.basic.floor_area_max ?? '')}" /></div>
      </div>
      <div style="margin-top:10px">
        <label style="font-size:12px;color:var(--muted);font-weight:600">Allowed layouts (leave all unchecked for any)</label>
        <div class="layouts-grid">
          ${ALLOWED_LAYOUTS.map(
            (l) => `
            <label class="layout-pill">
              <input type="checkbox" class="cfg-layout" value="${l}" ${selectedLayouts.has(l.toLowerCase()) ? 'checked' : ''} /> ${l}
            </label>`
          ).join('')}
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Persistent Storage</h3>
          <code class="ini-section-tag">[storage]</code>
        </div>
        <div class="portal-header-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btnCfgExportDb" ${cfg.storage.enabled ? '' : 'disabled'} title="Download seen-ads database">Export DB</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btnCfgImportDb" ${cfg.storage.enabled ? '' : 'disabled'} title="Import seen-ads database (.db or .json)">Import DB</button>
          <label class="checkbox-inline"><input type="checkbox" id="cfg_storage_enabled" ${cfg.storage.enabled ? 'checked' : ''} /> Enabled</label>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="cfg_storage_provider">Provider<span class="req-star req-storage" aria-hidden="true">*</span></label>
          <select id="cfg_storage_provider">
            <option value="Sqlite" ${String(cfg.storage.provider).toLowerCase() === 'sqlite' ? 'selected' : ''}>Sqlite</option>
            <option value="Json" ${String(cfg.storage.provider).toLowerCase() === 'json' ? 'selected' : ''}>Json</option>
          </select>
        </div>
        <div class="field">
          <label for="cfg_storage_path">Database / JSON file path<span class="req-star req-storage" aria-hidden="true">*</span></label>
          <input type="text" id="cfg_storage_path" value="${escapeHtml(cfg.storage.path)}" placeholder="/app/data/instance.db" />
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>File Output Handler</h3>
          <code class="ini-section-tag">[file]</code>
        </div>
        <label class="checkbox-inline"><input type="checkbox" id="cfg_file_enabled" ${cfg.file.enabled ? 'checked' : ''} /> Enabled</label>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cfg_file_main">Main file path<span class="req-star req-file" aria-hidden="true">*</span></label><input type="text" id="cfg_file_main" value="${escapeHtml(cfg.file.main_path)}" /></div>
        <div class="field"><label for="cfg_file_new">New posts file path<span class="req-star req-file-sep" aria-hidden="true">*</span></label><input type="text" id="cfg_file_new" value="${escapeHtml(cfg.file.new_posts_path)}" /></div>
        <div class="field">
          <label for="cfg_file_format">Print format</label>
          <select id="cfg_file_format">
            <option value="PlainText" ${String(cfg.file.print_format).toLowerCase() === 'plaintext' ? 'selected' : ''}>PlainText</option>
            <option value="Html" ${String(cfg.file.print_format).toLowerCase() === 'html' ? 'selected' : ''}>Html</option>
          </select>
        </div>
        <div class="field field-checkbox">
          <input type="checkbox" id="cfg_file_sep" ${cfg.file.separate_new_posts ? 'checked' : ''} />
          <label for="cfg_file_sep">Separate new posts file</label>
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Email Notifications</h3>
          <code class="ini-section-tag">[email]</code>
        </div>
        <label class="checkbox-inline"><input type="checkbox" id="cfg_email_enabled" ${cfg.email.enabled ? 'checked' : ''} /> Enabled</label>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cfg_email_from">From<span class="req-star req-email" aria-hidden="true">*</span></label><input type="text" id="cfg_email_from" value="${escapeHtml(cfg.email.from)}" /></div>
        <div class="field"><label for="cfg_email_to">To (comma-separated)<span class="req-star req-email" aria-hidden="true">*</span></label><input type="text" id="cfg_email_to" value="${escapeHtml((cfg.email.to ?? []).join(', '))}" /></div>
        <div class="field"><label for="cfg_email_cc">CC</label><input type="text" id="cfg_email_cc" value="${escapeHtml((cfg.email.cc ?? []).join(', '))}" /></div>
        <div class="field"><label for="cfg_email_bcc">BCC</label><input type="text" id="cfg_email_bcc" value="${escapeHtml((cfg.email.bcc ?? []).join(', '))}" /></div>
        <div class="field"><label for="cfg_email_sender">Sender name<span class="req-star req-email" aria-hidden="true">*</span></label><input type="text" id="cfg_email_sender" value="${escapeHtml(cfg.email.sender_name)}" /></div>
        <div class="field"><label for="cfg_email_host">SMTP host<span class="req-star req-email" aria-hidden="true">*</span></label><input type="text" id="cfg_email_host" value="${escapeHtml(cfg.email.smtp_server_host)}" /></div>
        <div class="field"><label for="cfg_email_port">SMTP port<span class="req-star req-email" aria-hidden="true">*</span></label><input type="number" id="cfg_email_port" value="${escapeHtml(cfg.email.smtp_server_port ?? '')}" /></div>
        <div class="field"><label for="cfg_email_user">Username<span class="req-star req-email" aria-hidden="true">*</span></label><input type="text" id="cfg_email_user" value="${escapeHtml(cfg.email.username)}" /></div>
        <div class="field">
          <label for="cfg_email_pass" title="${cfg.email.hasPassword ? 'Password is set — leave blank to keep existing password' : 'SMTP login password'}">Password<span class="req-star req-email" aria-hidden="true">*</span></label>
          <input type="password" id="cfg_email_pass" value="" placeholder="${cfg.email.hasPassword ? '•••••••• (leave blank to keep)' : 'Enter password'}" autocomplete="new-password" />
        </div>
        <div class="field field-checkbox">
          <input type="checkbox" id="cfg_email_tls" ${cfg.email.use_secure_connection ? 'checked' : ''} />
          <label for="cfg_email_tls">Use TLS/SSL</label>
        </div>
        <div class="field field-checkbox">
          <input type="checkbox" id="cfg_email_skip" ${cfg.email.skip_initial_notification ? 'checked' : ''} />
          <label for="cfg_email_skip">Skip initial notification</label>
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Node.js Web Scraper</h3>
          <code class="ini-section-tag">[nodejs]</code>
        </div>
        <div class="portal-header-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btnToggleCookiesEditor">Edit / Paste Cookies JSON</button>
          <label class="checkbox-inline"><input type="checkbox" id="cfg_nodejs_enabled" ${cfg.nodejs.enabled ? 'checked' : ''} /> Enabled</label>
        </div>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cfg_nodejs_bin" title="Absolute path to Node.js executable (optional)">Node executable</label><input type="text" id="cfg_nodejs_bin" value="${escapeHtml(cfg.nodejs.path_to_node_executable)}" placeholder="Default system node" /></div>
        <div class="field"><label for="cfg_nodejs_script">Script path<span class="req-star req-nodejs" aria-hidden="true">*</span></label><input type="text" id="cfg_nodejs_script" value="${escapeHtml(cfg.nodejs.path_to_script)}" placeholder="./scraper/index.js" /></div>
        <div class="field"><label for="cfg_nodejs_timeout">Timeout (seconds)<span class="req-star req-nodejs" aria-hidden="true">*</span></label><input type="number" id="cfg_nodejs_timeout" min="0" value="${escapeHtml(cfg.nodejs.page_scraping_timeout_seconds)}" /></div>
        <div class="field"><label for="cfg_nodejs_cookies" title="Path to cookies JSON file (auto-created when saving JSON if left blank)">Cookies file path</label><input type="text" id="cfg_nodejs_cookies" value="${escapeHtml(cfg.nodejs.path_to_cookies_file)}" placeholder="./scraper/cookies.json" /></div>
      </div>
      <div class="cookies-editor-box hidden" id="cookiesEditorBox">
        <textarea id="cookiesJsonInput" spellcheck="false" placeholder='[&#10;  {&#10;    "name": "euconsent-v2",&#10;    "value": "...",&#10;    "domain": ".sreality.cz",&#10;    "path": "/"&#10;  }&#10;]'></textarea>
        <div class="bulk-portals-footer">
          <span class="muted" id="cookiesJsonStatus">Paste a JSON array of Puppeteer cookies.</span>
          <div class="bulk-portals-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="btnFormatCookiesJson">Format JSON</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btnCloseCookiesEditor">Close</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnSaveCookiesJson" disabled>Save Cookies JSON</button>
          </div>
        </div>
      </div>
    </div>

    <div class="config-section">
      <div class="config-section-header">
        <div class="config-section-title">
          <h3>Google Cloud Logging</h3>
          <code class="ini-section-tag">[gcloud]</code>
        </div>
        <label class="checkbox-inline"><input type="checkbox" id="cfg_gcloud_enabled" ${cfg.gcloud.enable_cloud_logging ? 'checked' : ''} /> Enabled</label>
      </div>
      <div class="form-grid">
        <div class="field"><label for="cfg_gcloud_app">Application ID</label><input type="text" id="cfg_gcloud_app" value="${escapeHtml(cfg.gcloud.application_id)}" /></div>
        <div class="field"><label for="cfg_gcloud_proj">Project ID</label><input type="text" id="cfg_gcloud_proj" value="${escapeHtml(cfg.gcloud.project_id)}" /></div>
        <div class="field"><label for="cfg_gcloud_svc">Service Name</label><input type="text" id="cfg_gcloud_svc" value="${escapeHtml(cfg.gcloud.service_name)}" /></div>
      </div>
    </div>
  `;

  renderPortalRows(cfg.portals ?? []);

  $('btnAddPortal').addEventListener('click', () => {
    const list = $('portalEditorList');
    const item = createPortalEditorItem({ url: '', enabled: true, portalName: 'New' });
    list.appendChild(item);
    item.querySelector('.portal-url').focus();
    validateConfigForm();
  });

  const parseBulkLines = (raw) => {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const valid = [];
    const invalid = [];
    for (const line of lines) {
      let enabled = true;
      let candidate = line;
      if (candidate.startsWith(';') || candidate.startsWith('#')) {
        enabled = false;
        candidate = candidate.replace(/^[;#]+\s*/, '');
      }
      // Also strip optional INI "0=" prefix if pasted directly from a config.ini
      candidate = candidate.replace(/^\d+\s*=\s*/, '');
      try {
        const u = new URL(candidate);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          valid.push({ url: candidate, enabled });
        } else {
          invalid.push(line);
        }
      } catch {
        invalid.push(line);
      }
    }
    return { valid, invalid };
  };

  const updateBulkStatus = () => {
    const textarea = $('bulkPortalsInput');
    const statusEl = $('bulkPortalsStatus');
    const applyBtn = $('btnApplyBulkPortals');
    const { valid, invalid } = parseBulkLines(textarea.value);
    if (valid.length === 0 && invalid.length === 0) {
      statusEl.textContent = 'Enter one URL per line.';
      statusEl.className = 'muted';
      textarea.classList.remove('input-invalid');
      applyBtn.disabled = true;
    } else if (invalid.length > 0) {
      statusEl.textContent = `${valid.length} valid, ${invalid.length} invalid URL ${invalid.length === 1 ? 'line' : 'lines'} (must start with http:// or https://).`;
      statusEl.className = 'field-error';
      textarea.classList.add('input-invalid');
      applyBtn.disabled = true;
    } else {
      statusEl.textContent = `Ready to add ${valid.length} ${valid.length === 1 ? 'URL' : 'URLs'}.`;
      statusEl.className = 'muted';
      textarea.classList.remove('input-invalid');
      applyBtn.disabled = false;
    }
  };

  $('btnToggleBulkPortals').addEventListener('click', () => {
    const box = $('bulkPortalsBox');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) {
      updateBulkStatus();
      $('bulkPortalsInput').focus();
    }
  });

  $('btnCancelBulkPortals').addEventListener('click', () => {
    $('bulkPortalsInput').value = '';
    $('bulkPortalsBox').classList.add('hidden');
    updateBulkStatus();
  });

  $('bulkPortalsInput').addEventListener('input', (e) => {
    e.stopPropagation();
    updateBulkStatus();
  });

  $('btnApplyBulkPortals').addEventListener('click', () => {
    const { valid, invalid } = parseBulkLines($('bulkPortalsInput').value);
    if (invalid.length > 0 || valid.length === 0) return;

    const list = $('portalEditorList');
    const existingUrls = new Set(
      [...list.querySelectorAll('.portal-url')].map((el) => el.value.trim()).filter(Boolean)
    );

    let addedCount = 0;
    let skippedCount = 0;
    for (const entry of valid) {
      if (existingUrls.has(entry.url)) {
        skippedCount += 1;
        continue;
      }
      existingUrls.add(entry.url);
      list.appendChild(createPortalEditorItem(entry));
      addedCount += 1;
    }

    $('bulkPortalsInput').value = '';
    $('bulkPortalsBox').classList.add('hidden');
    updateBulkStatus();
    validateConfigForm();

    const msg =
      skippedCount > 0
        ? `Added ${addedCount} URL(s) (${skippedCount} duplicate skipped).`
        : `Added ${addedCount} URL(s). Click Save Config to apply.`;
    showToast(msg, 'success');
  });

  // Cookies JSON editor
  const validateCookiesJson = () => {
    const textarea = $('cookiesJsonInput');
    const statusEl = $('cookiesJsonStatus');
    const saveBtn = $('btnSaveCookiesJson');
    const raw = textarea.value.trim();

    if (!raw) {
      statusEl.textContent = 'Paste a JSON array of Puppeteer cookies.';
      statusEl.className = 'muted';
      textarea.classList.remove('input-invalid');
      saveBtn.disabled = true;
      return null;
    }

    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error('Root value must be a JSON array [...].');
      }
      for (let i = 0; i < parsed.length; i++) {
        const c = parsed[i];
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
          throw new Error(`Item #${i + 1} must be an object.`);
        }
        if (typeof c.name !== 'string' || !c.name.trim()) {
          throw new Error(`Item #${i + 1} is missing a non-empty "name".`);
        }
        if (typeof c.value !== 'string') {
          throw new Error(`Item #${i + 1} must have a string "value".`);
        }
        if (typeof c.domain !== 'string' && typeof c.url !== 'string') {
          throw new Error(`Item #${i + 1} must have a "domain" or "url".`);
        }
      }
      statusEl.textContent = `Valid JSON — ${parsed.length} ${parsed.length === 1 ? 'cookie' : 'cookies'} ready to save.`;
      statusEl.className = 'muted';
      textarea.classList.remove('input-invalid');
      saveBtn.disabled = false;
      return parsed;
    } catch (err) {
      statusEl.textContent = err.message;
      statusEl.className = 'field-error';
      textarea.classList.add('input-invalid');
      saveBtn.disabled = true;
      return null;
    }
  };

  $('btnToggleCookiesEditor').addEventListener('click', async () => {
    const box = $('cookiesEditorBox');
    const opening = box.classList.contains('hidden');
    box.classList.toggle('hidden');
    if (!opening) return;

    const statusEl = $('cookiesJsonStatus');
    statusEl.textContent = 'Loading cookies file…';
    statusEl.className = 'muted';
    try {
      const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/cookies`);
      $('cookiesJsonInput').value = res.content || '';
      validateCookiesJson();
      $('cookiesJsonInput').focus();
    } catch (err) {
      statusEl.textContent = `Could not load cookies: ${err.message}`;
      statusEl.className = 'field-error';
    }
  });

  $('btnCloseCookiesEditor').addEventListener('click', () => {
    $('cookiesEditorBox').classList.add('hidden');
  });

  $('cookiesJsonInput').addEventListener('input', (e) => {
    e.stopPropagation();
    validateCookiesJson();
  });

  $('btnFormatCookiesJson').addEventListener('click', () => {
    const parsed = validateCookiesJson();
    if (parsed) {
      $('cookiesJsonInput').value = JSON.stringify(parsed, null, 2);
      validateCookiesJson();
    }
  });

  $('btnSaveCookiesJson').addEventListener('click', async () => {
    if (!validateCookiesJson()) return;
    const cookiesPathInput = $('cfg_nodejs_cookies');
    const targetPath = cookiesPathInput.value.trim();
    try {
      const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/cookies`, {
        method: 'PUT',
        body: JSON.stringify({
          content: $('cookiesJsonInput').value,
          path: targetPath
        })
      });
      $('cookiesJsonInput').value = res.content;
      validateCookiesJson();
      if (!targetPath && res.path) {
        cookiesPathInput.value = res.path;
        validateConfigForm();
        showToast(`Saved ${res.count} cookie(s) to ${res.path}. Click Save Config to link it.`, 'success');
      } else {
        showToast(`Saved ${res.count} cookie(s) to ${res.path}.`, 'success');
      }
    } catch (err) {
      showToast(`Failed to save cookies: ${err.message}`, 'error');
    }
  });

  $('btnCfgExportDb')?.addEventListener('click', () => exportStorageDb());
  $('btnCfgImportDb')?.addEventListener('click', () => triggerImportStorageDb());

  // Wire real-time validation across all configuration inputs
  form.addEventListener('input', validateConfigForm);
  form.addEventListener('change', validateConfigForm);
  validateConfigForm();
}

function setFieldError(inputEl, message) {
  if (!inputEl) return;
  const field = inputEl.closest('.field');
  if (!field) return;
  let errEl = field.querySelector('.field-error');
  if (!errEl) {
    errEl = document.createElement('span');
    errEl.className = 'field-error';
    field.appendChild(errEl);
  }
  if (message) {
    inputEl.classList.add('input-invalid');
    inputEl.setAttribute('aria-invalid', 'true');
    errEl.textContent = message;
    errEl.classList.remove('hidden');
  } else {
    inputEl.classList.remove('input-invalid');
    inputEl.removeAttribute('aria-invalid');
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function validateConfigForm() {
  const form = $('configForm');
  if (!form || !state.config) return true;

  let errorCount = 0;
  const check = (id, message) => {
    setFieldError($(id), message);
    if (message) errorCount += 1;
  };

  // [general]
  const rawInterval = $('cfg_interval')?.value.trim() ?? '';
  const intervalNum = Number(rawInterval);
  if (!rawInterval || !Number.isInteger(intervalNum) || intervalNum < 1) {
    check('cfg_interval', 'Must be a whole number of at least 1 minute.');
  } else {
    check('cfg_interval', '');
  }

  const startAt = $('cfg_start_at')?.value.trim() ?? '';
  if (startAt && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(startAt)) {
    check('cfg_start_at', 'Use 24h HH:mm:ss format (e.g. 08:30:00) or leave blank.');
  } else {
    check('cfg_start_at', '');
  }

  // [portals]
  document.querySelectorAll('#portalEditorList .portal-editor-item').forEach((item) => {
    const urlInput = item.querySelector('.portal-url');
    const badgeEl = item.querySelector('.portal-badge');
    const errEl = item.querySelector('.portal-error');
    const val = urlInput.value.trim();
    if (badgeEl) badgeEl.textContent = detectPortalNameClient(val);
    let msg = '';
    if (val) {
      try {
        const parsed = new URL(val);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          msg = 'URL must start with http:// or https://.';
        }
      } catch {
        msg = 'Enter a valid URL starting with http:// or https://.';
      }
    }
    if (msg) {
      errorCount += 1;
      urlInput.classList.add('input-invalid');
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    } else {
      urlInput.classList.remove('input-invalid');
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  });

  // [basic]
  const basicEnabled = Boolean($('cfg_basic_enabled')?.checked);
  const pMinRaw = $('cfg_price_min')?.value.trim() ?? '';
  const pMaxRaw = $('cfg_price_max')?.value.trim() ?? '';
  const pMin = pMinRaw === '' ? null : Number(pMinRaw);
  const pMax = pMaxRaw === '' ? null : Number(pMaxRaw);
  check('cfg_price_min', basicEnabled && pMin !== null && pMin < 0 ? 'Must be >= 0.' : '');
  check(
    'cfg_price_max',
    basicEnabled && pMax !== null && pMax < 0
      ? 'Must be >= 0.'
      : basicEnabled && pMin !== null && pMax !== null && pMax < pMin
        ? 'Max price must be >= Min price.'
        : ''
  );

  const aMinRaw = $('cfg_area_min')?.value.trim() ?? '';
  const aMaxRaw = $('cfg_area_max')?.value.trim() ?? '';
  const aMin = aMinRaw === '' ? null : Number(aMinRaw);
  const aMax = aMaxRaw === '' ? null : Number(aMaxRaw);
  check('cfg_area_min', basicEnabled && aMin !== null && aMin < 0 ? 'Must be >= 0.' : '');
  check(
    'cfg_area_max',
    basicEnabled && aMax !== null && aMax < 0
      ? 'Must be >= 0.'
      : basicEnabled && aMin !== null && aMax !== null && aMax < aMin
        ? 'Max floor area must be >= Min floor area.'
        : ''
  );

  const toggleReqStars = (selector, visible) => {
    form.querySelectorAll(selector).forEach((el) => el.classList.toggle('hidden', !visible));
  };
  toggleReqStars('.req-storage', Boolean($('cfg_storage_enabled')?.checked));
  toggleReqStars('.req-file', Boolean($('cfg_file_enabled')?.checked));
  toggleReqStars('.req-file-sep', Boolean($('cfg_file_enabled')?.checked && $('cfg_file_sep')?.checked));
  toggleReqStars('.req-email', Boolean($('cfg_email_enabled')?.checked));
  toggleReqStars('.req-nodejs', Boolean($('cfg_nodejs_enabled')?.checked));

  // [storage]
  const storageEnabled = Boolean($('cfg_storage_enabled')?.checked);
  const storagePath = $('cfg_storage_path')?.value.trim() ?? '';
  check('cfg_storage_path', storageEnabled && !storagePath ? 'Storage path is required when enabled.' : '');

  // [file]
  const fileEnabled = Boolean($('cfg_file_enabled')?.checked);
  const fileMain = $('cfg_file_main')?.value.trim() ?? '';
  const fileSep = Boolean($('cfg_file_sep')?.checked);
  const fileNew = $('cfg_file_new')?.value.trim() ?? '';
  check('cfg_file_main', fileEnabled && !fileMain ? 'Main file path is required when file output is enabled.' : '');
  check('cfg_file_new', fileEnabled && fileSep && !fileNew ? 'New posts path is required when separate file is enabled.' : '');

  // [email]
  const emailEnabled = Boolean($('cfg_email_enabled')?.checked);
  const emailFrom = $('cfg_email_from')?.value.trim() ?? '';
  const emailTo = $('cfg_email_to')?.value.trim() ?? '';
  const emailHost = $('cfg_email_host')?.value.trim() ?? '';
  const emailPortRaw = $('cfg_email_port')?.value.trim() ?? '';
  const emailPort = emailPortRaw === '' ? null : Number(emailPortRaw);
  check('cfg_email_from', emailEnabled && !emailFrom ? 'Sender email is required when email is enabled.' : '');
  check('cfg_email_to', emailEnabled && !emailTo ? 'At least one recipient is required when email is enabled.' : '');
  check('cfg_email_host', emailEnabled && !emailHost ? 'SMTP host is required when email is enabled.' : '');
  check(
    'cfg_email_port',
    emailEnabled && emailPort !== null && (!Number.isInteger(emailPort) || emailPort < 1 || emailPort > 65535)
      ? 'SMTP port must be between 1 and 65535.'
      : ''
  );

  // [nodejs]
  const nodeEnabled = Boolean($('cfg_nodejs_enabled')?.checked);
  const nodeScript = $('cfg_nodejs_script')?.value.trim() ?? '';
  const nodeTimeoutRaw = $('cfg_nodejs_timeout')?.value.trim() ?? '';
  const nodeTimeout = nodeTimeoutRaw === '' ? null : Number(nodeTimeoutRaw);
  check('cfg_nodejs_script', nodeEnabled && !nodeScript ? 'Script path is required when scraper is enabled.' : '');
  check(
    'cfg_nodejs_timeout',
    nodeEnabled && (nodeTimeout === null || !Number.isFinite(nodeTimeout) || nodeTimeout < 0)
      ? 'Timeout must be a number >= 0 (0 = no timeout).'
      : ''
  );

  const hint = $('configSaveHint');
  const hasErrors = errorCount > 0;
  $('btnSaveConfig').disabled = hasErrors;
  $('btnSaveAndRestart').disabled = hasErrors;
  if (hasErrors) {
    hint.textContent = `Fix ${errorCount} validation ${errorCount === 1 ? 'error' : 'errors'} before saving.`;
    hint.classList.add('config-save-hint-error');
  } else {
    hint.textContent = 'Changes are written directly to the instance INI file.';
    hint.classList.remove('config-save-hint-error');
  }

  return !hasErrors;
}

function collectConfigFromForm() {
  const numOrNull = (id) => {
    const v = $(id).value.trim();
    return v === '' ? null : Number(v);
  };
  const csv = (id) =>
    $(id)
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const portals = [...document.querySelectorAll('#portalEditorList .portal-editor-row')]
    .map((row) => ({
      enabled: row.querySelector('.portal-enabled').checked,
      url: row.querySelector('.portal-url').value.trim()
    }))
    .filter((p) => p.url.length > 0);

  const layouts = [...document.querySelectorAll('.cfg-layout:checked')].map((el) => el.value);

  return {
    general: {
      check_interval_minutes: Number($('cfg_interval').value),
      start_periodic_check_at: $('cfg_start_at').value.trim(),
      perform_check_on_startup: $('cfg_startup').checked,
      enable_multiple_portal_instances: $('cfg_multi').checked
    },
    gcloud: {
      enable_cloud_logging: $('cfg_gcloud_enabled').checked,
      application_id: $('cfg_gcloud_app').value.trim(),
      project_id: $('cfg_gcloud_proj').value.trim(),
      service_name: $('cfg_gcloud_svc').value.trim()
    },
    portals,
    email: {
      enabled: $('cfg_email_enabled').checked,
      from: $('cfg_email_from').value.trim(),
      to: csv('cfg_email_to'),
      cc: csv('cfg_email_cc'),
      bcc: csv('cfg_email_bcc'),
      sender_name: $('cfg_email_sender').value.trim(),
      username: $('cfg_email_user').value.trim(),
      password: $('cfg_email_pass').value,
      smtp_server_host: $('cfg_email_host').value.trim(),
      smtp_server_port: numOrNull('cfg_email_port'),
      use_secure_connection: $('cfg_email_tls').checked,
      skip_initial_notification: $('cfg_email_skip').checked
    },
    file: {
      enabled: $('cfg_file_enabled').checked,
      main_path: $('cfg_file_main').value.trim(),
      separate_new_posts: $('cfg_file_sep').checked,
      new_posts_path: $('cfg_file_new').value.trim(),
      print_format: $('cfg_file_format').value
    },
    basic: {
      enabled: $('cfg_basic_enabled').checked,
      price_min: numOrNull('cfg_price_min'),
      price_max: numOrNull('cfg_price_max'),
      floor_area_min: numOrNull('cfg_area_min'),
      floor_area_max: numOrNull('cfg_area_max'),
      layouts
    },
    nodejs: {
      enabled: $('cfg_nodejs_enabled').checked,
      path_to_node_executable: $('cfg_nodejs_bin').value.trim(),
      path_to_script: $('cfg_nodejs_script').value.trim(),
      page_scraping_timeout_seconds: Number($('cfg_nodejs_timeout').value || 0),
      path_to_cookies_file: $('cfg_nodejs_cookies').value.trim()
    },
    storage: {
      enabled: $('cfg_storage_enabled').checked,
      provider: $('cfg_storage_provider').value,
      path: $('cfg_storage_path').value.trim()
    }
  };
}

async function exportStorageDb() {
  if (!state.selectedId) return false;
  try {
    const res = await fetch(`/api/instances/${encodeURIComponent(state.selectedId)}/storage-export`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const disposition = res.headers.get('content-disposition') || '';
    const nameMatch = /filename="([^"]+)"/.exec(disposition);
    const filename = nameMatch ? nameMatch[1] : `ad-posts-${state.selectedId}.db`;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Exported ${filename}.`, 'success');
    return true;
  } catch (err) {
    showToast(`DB export failed: ${err.message}`, 'error');
    return false;
  }
}

function triggerImportStorageDb() {
  const inst = getSelectedInstance();
  if (!inst || !inst.storageEnabled) {
    showToast('Enable persistent [storage] and save configuration before importing a database.', 'error');
    return;
  }
  const input = $('importDbFileInput');
  input.value = '';
  input.click();
}

async function handleImportStorageFile(file) {
  if (!file || !state.selectedId) return;
  const inst = getSelectedInstance();
  const isRunning = inst && (inst.status === 'running' || inst.status === 'starting');
  const confirmMsg = isRunning
    ? `Import '${file.name}' into '${inst.name}'? This will replace the current database and restart the instance to load imported ads.`
    : `Import '${file.name}' into '${inst.name}'? This will replace any existing database file at its configured storage path.`;
  if (!confirm(confirmMsg)) return;

  try {
    const res = await fetch(`/api/instances/${encodeURIComponent(state.selectedId)}/storage-import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (data.instance) updateInstanceInList(data.instance);
    if (state.activeTab === 'ads') await loadAds(true);
    const msg = data.restarted
      ? `Imported ${data.count} ad(s) and restarted instance.`
      : `Imported ${data.count} ad(s) into ${data.path}.`;
    showToast(msg, 'success');
  } catch (err) {
    showToast(`DB import failed: ${err.message}`, 'error');
  }
}

async function saveConfig(restart = false) {
  if (!state.selectedId) return;
  if (!validateConfigForm()) {
    const firstInvalid = document.querySelector('#configForm .input-invalid');
    firstInvalid?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    firstInvalid?.focus();
    return;
  }
  try {
    const payload = collectConfigFromForm();
    const res = await api(
      `/api/instances/${encodeURIComponent(state.selectedId)}/config${restart ? '?restart=true' : ''}`,
      { method: 'PUT', body: JSON.stringify(payload) }
    );
    state.config = res.config;
    updateInstanceInList(res.instance);
    renderConfigForm();
    showToast(restart ? 'Configuration saved and instance restarted.' : 'Configuration saved.', 'success');
  } catch (err) {
    showToast(`Save failed: ${err.message}`, 'error');
  }
}

// ---------- Tab 4: Live Logs ----------

async function loadLogs() {
  if (!state.selectedId) return;
  try {
    const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/logs`);
    state.logs = res.logs ?? [];
    renderLogs();
  } catch (err) {
    showToast(`Failed to load logs: ${err.message}`, 'error');
  }
}

function logMatchesFilter(log) {
  const level = $('logLevelFilter').value;
  if (level !== 'ALL') {
    if (level === 'ERROR') {
      if (log.level !== 'ERROR' && log.level !== 'FATAL') return false;
    } else if (log.level !== level) {
      return false;
    }
  }
  const q = $('logSearch').value.trim().toLowerCase();
  if (q && !log.raw.toLowerCase().includes(q)) return false;
  return true;
}

const NLOG_DISPLAY_RE = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+\[([A-Z]+)\]\s+>\s+\(([^)]*)\):\s*(.*)$/;

function shortenCallsite(callsite) {
  if (!callsite) return '';
  const noLine = callsite.replace(/:\d+$/, '');
  const parts = noLine.split('.');
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  }
  return noLine;
}

function formatLogTime(rawTs, fallbackIso) {
  if (rawTs) {
    const timePart = rawTs.split(/\s+/)[1] || rawTs;
    return timePart.slice(0, 12);
  }
  if (!fallbackIso) return '';
  const d = new Date(fallbackIso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toTimeString().slice(0, 8);
}

function highlightLogMessage(message) {
  if (/^-{8,}$/.test(message.trim())) {
    return `<span class="log-hl-divider">${escapeHtml(message)}</span>`;
  }

  let html = escapeHtml(message);

  // Clickable URLs
  html = html.replace(
    /(https?:\/\/[^\s\]'"]+)/g,
    '<a class="log-hl-url" href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // Portal names like "(Sreality.cz):" or "&#39;Sreality.cz&#39;"
  html = html.replace(
    /^(\()([^)]+)(\):)/,
    '<span class="log-hl-portal">$2</span>'
  );
  html = html.replace(
    /(Ads portal |from |Handler )&#39;([^&]+)&#39;/g,
    '$1<span class="log-hl-portal">$2</span>'
  );

  // Ad counts (e.g. "Parsed 20 ads", "processed 2 ads", "initial 35 post(s)", "Filtered 12 post(s)")
  html = html.replace(
    /\b(Parsed|processed|Downloaded initial|Filtered|delivered)\s+(\d+)(\s+(?:ads|unseen Ad post\(s\)|post\(s\)))/gi,
    '$1 <span class="log-hl-count">$2</span>$3'
  );

  // Durations like "in 0.0565611 s." or "of 360 minute(s)"
  html = html.replace(
    /\bin\s+(\d+(?:\.\d+)?\s*s)\b/g,
    'in <span class="log-hl-duration">$1</span>'
  );

  return html;
}

function isMilestoneMessage(msg) {
  return (
    msg.startsWith('Starting Real estate Watcher engine') ||
    msg.startsWith('Real estates Watcher has been started') ||
    msg.startsWith('Real estates Watcher has been stopped') ||
    msg.startsWith('Periodic check started') ||
    msg.startsWith('Periodic check finished')
  );
}

function createLogRowElement(log) {
  const match = NLOG_DISPLAY_RE.exec(log.raw || '');
  const row = document.createElement('div');

  if (!match) {
    // Stack trace or continuation line (e.g. "[URL = ...]" or exception frame)
    row.className = 'log-row log-row-continuation';
    row.innerHTML = `<div class="log-continuation-text">${highlightLogMessage(log.raw || log.message || '')}</div>`;
    return row;
  }

  const [, rawTs, level, callsite, msg] = match;
  const trimmedMsg = msg.trim();
  const shortSrc = shortenCallsite(callsite);
  const milestone = isMilestoneMessage(trimmedMsg);

  row.className = `log-row log-row-${level}${milestone ? ' log-row-milestone' : ''}`;
  row.innerHTML = `
    <span class="log-time" title="${escapeHtml(rawTs)}">${escapeHtml(formatLogTime(rawTs, log.timestamp))}</span>
    <span class="log-lvl log-lvl-${escapeHtml(level)}">${escapeHtml(level)}</span>
    ${shortSrc ? `<span class="log-source" title="${escapeHtml(callsite)}">${escapeHtml(shortSrc)}</span>` : ''}
    <span class="log-msg log-msg-${escapeHtml(level)}">${highlightLogMessage(trimmedMsg)}</span>
  `;
  return row;
}

function updateLogCount(visibleCount) {
  const el = $('logCount');
  if (!el) return;
  el.textContent =
    visibleCount === state.logs.length
      ? `${state.logs.length} lines`
      : `${visibleCount} / ${state.logs.length} lines`;
}

function renderLogs() {
  const consoleEl = $('logConsole');
  consoleEl.classList.toggle('hide-source', !$('logShowSource').checked);
  const filtered = state.logs.filter(logMatchesFilter);
  updateLogCount(filtered.length);

  if (filtered.length === 0) {
    consoleEl.innerHTML = `<div class="empty-state">No log lines to display.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const l of filtered) {
    frag.appendChild(createLogRowElement(l));
  }
  consoleEl.replaceChildren(frag);
  if ($('logAutoScroll').checked) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
}

function appendLiveLog(log) {
  state.logs.push(log);
  if (state.logs.length > 500) state.logs.shift();
  if (state.activeTab !== 'logs') return;
  if (!logMatchesFilter(log)) {
    updateLogCount(state.logs.filter(logMatchesFilter).length);
    return;
  }
  const consoleEl = $('logConsole');
  if (consoleEl.querySelector('.empty-state')) {
    consoleEl.innerHTML = '';
  }
  consoleEl.appendChild(createLogRowElement(log));
  updateLogCount(consoleEl.children.length);
  if ($('logAutoScroll').checked) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
}

// ---------- Selection & Tabs ----------

function updateInstanceInList(snapshot) {
  if (!snapshot) return;
  const idx = state.instances.findIndex((i) => i.id === snapshot.id);
  if (idx >= 0) {
    state.instances[idx] = snapshot;
  } else {
    state.instances.push(snapshot);
  }
  renderInstanceList();
  if (state.selectedId === snapshot.id) {
    renderDetailHeader();
  }
}

async function selectInstance(id) {
  state.selectedId = id;
  state.adsPage = 1;
  renderInstanceList();
  renderDetailHeader();
  await loadActiveTab();
}

async function loadActiveTab() {
  if (!state.selectedId) return;
  if (state.activeTab === 'stats') await loadStats();
  else if (state.activeTab === 'ads') await loadAds(false);
  else if (state.activeTab === 'config') await loadConfig();
  else if (state.activeTab === 'logs') await loadLogs();
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  void loadActiveTab();
}

// ---------- SSE Connection ----------

function connectSse() {
  const indicator = $('sseIndicator');
  const es = new EventSource('/api/events');

  es.onopen = () => {
    indicator.textContent = '● Live';
    indicator.className = 'sse-indicator connected';
  };

  es.onerror = () => {
    indicator.textContent = '● Reconnecting…';
    indicator.className = 'sse-indicator disconnected';
  };

  es.addEventListener('hello', (e) => {
    const data = JSON.parse(e.data);
    state.instances = data.instances ?? [];
    if (!state.selectedId && state.instances.length > 0) {
      void selectInstance(state.instances[0].id);
    } else {
      renderInstanceList();
      renderDetailHeader();
    }
  });

  es.addEventListener('instances-updated', (e) => {
    state.instances = JSON.parse(e.data);
    renderInstanceList();
    renderDetailHeader();
  });

  es.addEventListener('status', (e) => {
    updateInstanceInList(JSON.parse(e.data));
  });

  es.addEventListener('run', (e) => {
    const payload = JSON.parse(e.data);
    if (payload.instanceId === state.selectedId && state.activeTab === 'stats') {
      void loadStats();
    }
  });

  es.addEventListener('log', (e) => {
    const payload = JSON.parse(e.data);
    if (payload.instanceId === state.selectedId) {
      appendLiveLog(payload.log);
    }
  });
}

// ---------- Wire Events & Boot ----------

function updateThemeButton() {
  const isLight = document.documentElement.dataset.theme === 'light';
  const btn = $('btnThemeToggle');
  if (!btn) return;
  btn.textContent = isLight ? '🌙 Dark' : '☀️ Light';
  btn.title = isLight ? 'Switch to dark theme' : 'Switch to light theme';
}

function wireEvents() {
  updateThemeButton();
  $('btnThemeToggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('rew-theme', next);
    updateThemeButton();
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btnReload').addEventListener('click', async () => {
    try {
      const res = await api('/api/instances/reload', { method: 'POST' });
      state.instances = res.instances;
      renderInstanceList();
      renderDetailHeader();
      showToast('Reloaded instance configurations.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnStartAll').addEventListener('click', async () => {
    try {
      await api('/api/instances/start-all', { method: 'POST' });
      showToast('Started all instances.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnStopAll').addEventListener('click', async () => {
    try {
      await api('/api/instances/stop-all', { method: 'POST' });
      showToast('Stopped all instances.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnStart').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      await api(`/api/instances/${encodeURIComponent(state.selectedId)}/start`, { method: 'POST' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnStop').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      await api(`/api/instances/${encodeURIComponent(state.selectedId)}/stop`, { method: 'POST' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnExportAndStop').addEventListener('click', async () => {
    if (!state.selectedId) return;
    const ok = await exportStorageDb();
    if (!ok) return;
    try {
      await api(`/api/instances/${encodeURIComponent(state.selectedId)}/stop`, { method: 'POST' });
      showToast('Database exported and instance stopped.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnRestart').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      await api(`/api/instances/${encodeURIComponent(state.selectedId)}/restart`, { method: 'POST' });
      showToast('Instance restarted.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnAdopt').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}/adopt`, { method: 'POST' });
      updateInstanceInList(res.instance);
      showToast('Instance adopted under dashboard control.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnUnregister').addEventListener('click', async () => {
    if (!state.selectedId) return;
    if (!confirm(`Remove '${state.selectedId}' from dashboard? The config.ini file on disk will NOT be deleted.`)) return;
    try {
      const res = await api(`/api/instances/${encodeURIComponent(state.selectedId)}`, { method: 'DELETE' });
      state.instances = res.instances;
      state.selectedId = state.instances[0]?.id ?? null;
      renderInstanceList();
      renderDetailHeader();
      if (state.selectedId) await loadActiveTab();
      showToast('Instance removed from dashboard.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  let addInstanceMode = 'create';
  const setAddInstanceMode = (mode) => {
    addInstanceMode = mode;
    document.querySelectorAll('.add-mode-btn').forEach((btn) => {
      const active = btn.dataset.addMode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    $('addModeImport').classList.toggle('hidden', mode !== 'import');
    $('addModeLink').classList.toggle('hidden', mode !== 'link');
    $('addModeCreateHint').classList.toggle('hidden', mode !== 'create');
    const nameInput = $('newInstanceName');
    const submitBtn = $('btnSubmitAddInstance');
    if (mode === 'create') {
      nameInput.placeholder = 'Instance name (e.g. brno-flats)';
      submitBtn.textContent = 'Create & Configure';
    } else if (mode === 'import') {
      nameInput.placeholder = 'Instance name (auto from filename)';
      submitBtn.textContent = 'Import & Configure';
    } else {
      nameInput.placeholder = 'Display name (optional)';
      submitBtn.textContent = 'Link Instance';
    }
  };

  const openAddInstanceForm = (mode = 'create') => {
    setAddInstanceMode(mode);
    $('addInstanceForm').classList.remove('hidden');
    if (mode === 'link') {
      $('newInstancePath').focus();
    } else if (mode === 'import') {
      $('importIniFileInput').focus();
    } else {
      $('newInstanceName').focus();
    }
  };

  document.querySelectorAll('.add-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setAddInstanceMode(btn.dataset.addMode));
  });

  $('importIniFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file || $('newInstanceName').value.trim()) return;
    const base = file.name.replace(/\.ini$/i, '').replace(/^config-/i, '');
    if (base) $('newInstanceName').value = base;
  });

  $('btnShowAddInstance').addEventListener('click', () => {
    const form = $('addInstanceForm');
    if (form.classList.contains('hidden')) {
      openAddInstanceForm('create');
    } else {
      form.classList.add('hidden');
    }
  });

  $('btnHeroCreateInstance')?.addEventListener('click', () => openAddInstanceForm('create'));
  $('btnHeroImportInstance')?.addEventListener('click', () => openAddInstanceForm('import'));

  $('btnCancelAddInstance').addEventListener('click', () => {
    $('addInstanceForm').classList.add('hidden');
    $('addInstanceForm').reset();
    setAddInstanceMode('create');
  });

  $('addInstanceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('newInstanceName').value.trim();
    try {
      let payload;
      if (addInstanceMode === 'create') {
        if (!name) {
          showToast('Please enter a name for the new instance.', 'error');
          $('newInstanceName').focus();
          return;
        }
        payload = { mode: 'create', name };
      } else if (addInstanceMode === 'import') {
        const file = $('importIniFileInput').files?.[0];
        if (!file) {
          showToast('Please choose a .ini file to import.', 'error');
          return;
        }
        const iniContent = await file.text();
        const derivedName = name || file.name.replace(/\.ini$/i, '').replace(/^config-/i, '') || 'imported';
        payload = { mode: 'import', name: derivedName, iniContent };
      } else {
        const configPath = $('newInstancePath').value.trim();
        if (!configPath) {
          showToast('Please enter the path to an existing config.ini file.', 'error');
          $('newInstancePath').focus();
          return;
        }
        payload = { mode: 'link', configPath, name };
      }

      const res = await api('/api/instances', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      const createdMode = addInstanceMode;
      $('addInstanceForm').reset();
      $('addInstanceForm').classList.add('hidden');
      setAddInstanceMode('create');
      updateInstanceInList(res.instance);
      await selectInstance(res.instance.id);
      if (createdMode === 'create' || createdMode === 'import') {
        switchTab('config');
        showToast(
          createdMode === 'create'
            ? `Created '${res.instance.name}'. Fill in your portals and settings below, then click Save Config.`
            : `Imported '${res.instance.name}'. Review settings below before starting.`,
          'success'
        );
      } else {
        showToast(`Linked instance '${res.instance.name}'.`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnClearStats').addEventListener('click', async () => {
    if (!state.selectedId) return;
    if (!confirm('Clear recorded run statistics for this instance?')) return;
    try {
      await api(`/api/instances/${encodeURIComponent(state.selectedId)}/stats`, { method: 'DELETE' });
      await loadStats();
      showToast('Run history cleared.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Ads filters
  let searchTimer = null;
  $('adsSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadAds(true), 250);
  });
  ['adsPortalFilter', 'adsLayoutFilter', 'adsSort', 'adsMinPrice', 'adsMaxPrice'].forEach((id) => {
    $(id).addEventListener('change', () => loadAds(true));
  });
  $('btnRefreshAds').addEventListener('click', () => loadAds(false));
  $('btnAdsExportDb').addEventListener('click', () => exportStorageDb());
  $('btnAdsImportDb').addEventListener('click', () => triggerImportStorageDb());
  $('importDbFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) void handleImportStorageFile(file);
  });

  // Config actions
  $('btnExportConfig').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      const res = await fetch(`/api/instances/${encodeURIComponent(state.selectedId)}/config-export`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const text = await res.text();
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `config-${state.selectedId.replace(/[^a-zA-Z0-9._-]+/g, '_')}.ini`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Configuration exported as .ini.', 'success');
    } catch (err) {
      showToast(`Export failed: ${err.message}`, 'error');
    }
  });
  $('btnSaveConfig').addEventListener('click', () => saveConfig(false));
  $('btnSaveAndRestart').addEventListener('click', () => saveConfig(true));
  $('btnResetConfig').addEventListener('click', () => loadConfig());

  // Log filters
  $('logLevelFilter').addEventListener('change', renderLogs);
  $('logSearch').addEventListener('input', renderLogs);
  $('logShowSource').addEventListener('change', () => {
    $('logConsole').classList.toggle('hide-source', !$('logShowSource').checked);
  });
  $('btnCopyLogs').addEventListener('click', async () => {
    const text = state.logs.filter(logMatchesFilter).map((l) => l.raw).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast('Visible logs copied to clipboard.', 'success');
    } catch {
      showToast('Failed to copy logs.', 'error');
    }
  });
  $('btnClearLogView').addEventListener('click', () => {
    state.logs = [];
    renderLogs();
  });
}

async function init() {
  wireEvents();
  try {
    const res = await api('/api/instances');
    state.instances = res.instances ?? [];
    renderInstanceList();
    if (state.instances.length > 0) {
      await selectInstance(state.instances[0].id);
    }
  } catch (err) {
    showToast(`Failed to connect: ${err.message}`, 'error');
  }
  connectSse();

  // Keep relative "Last Run" times and live "Next Run" countdown ticking every second
  setInterval(() => {
    const inst = getSelectedInstance();
    if (inst) renderRunScheduleStrip(inst);
    renderInstanceList();
  }, 1000);
}

void init();

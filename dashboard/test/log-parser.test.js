import test from 'node:test';
import assert from 'node:assert/strict';
import { InstanceLogParser } from '../lib/log-parser.js';

test('InstanceLogParser extracts initial and periodic runs with per-portal counts and errors', () => {
  const completedRuns = [];
  const nextChecks = [];

  const parser = new InstanceLogParser({
    onRunComplete: (run) => completedRuns.push(run),
    onNextCheck: (next) => nextChecks.push(next)
  });

  const sampleLines = [
    '2026-12-24 10:00:00.0000 [INFO] > (ConsoleRunner.Main:79): Starting Real estate Watcher engine...',
    '2026-12-24 10:00:01.0000 [DEBUG] > (RealEstateAdsPortalBase.GetAdsDirectlyAsync:132): (Reality.idnes.cz): Parsed 20 ads from page.',
    '2026-12-24 10:00:02.0000 [DEBUG] > (RealEstateAdsPortalBase.GetAdsWithWebScraperAsync:102): (Sreality.cz): Parsed 15 ads from page.',
    '2026-12-24 10:00:02.5000 [DEBUG] > (RealEstatesWatchEngine.GetFilteredInitialPostsAsync:196): Downloaded initial 35 post(s) from 2 portal(s).',
    '2026-12-24 10:00:02.6000 [DEBUG] > (RealEstatesWatchEngine.GetFilteredInitialPostsAsync:203): Filtered 12 post(s) from all downloaded posts.',
    '2026-12-24 10:00:03.0000 [INFO] > (RealEstatesWatchEngine.StartCoreAsync:141): Real estates Watcher has been started with initial ads check and periodic checking interval of 10 minute(s), next check scheduled at 12/24/2026 10:10:00.',
    '2026-12-24 10:10:00.0000 [INFO] > (RealEstatesWatchEngine.CheckAdsAsync:355): Periodic check started.',
    '2026-12-24 10:10:01.0000 [DEBUG] > (RealEstateAdsPortalBase.GetAdsDirectlyAsync:132): (Reality.idnes.cz): Parsed 18 ads from page.',
    '2026-12-24 10:10:01.5000 [DEBUG] > (RealEstateAdsPortalBase.GetAdsDirectlyAsync:132): (Reality.idnes.cz): Parsed 7 ads from page.',
    "2026-12-24 10:10:03.0000 [ERROR] > (RealEstatesWatchEngine.GetCurrentAdsPortalsSnapshot:428): Error downloading new Ad posts from 'Sreality.cz': Timeout exceeded",
    '2026-12-24 10:10:03.5000 [INFO] > (RealEstatesWatchEngine.CheckAdsAsync:369): Periodic check finished - processed 2 ads.',
    '2026-12-24 10:10:03.6000 [DEBUG] > (RealEstatesWatchEngine.Timer_OnElapsed:344): Next periodic check is scheduled at 12/24/2026 10:20:00.'
  ];

  for (const line of sampleLines) {
    parser.feedLine(line);
  }

  assert.equal(completedRuns.length, 2);

  // Initial run
  const initial = completedRuns[0];
  assert.equal(initial.type, 'initial');
  assert.equal(initial.totalDownloaded, 35);
  assert.equal(initial.filteredCount, 12);
  assert.equal(initial.portals['Reality.idnes.cz'].count, 20);
  assert.equal(initial.portals['Sreality.cz'].count, 15);
  assert.equal(initial.durationMs, 3000);

  // Periodic run with two scrapes of same portal + 1 error on another portal
  const periodic = completedRuns[1];
  assert.equal(periodic.type, 'periodic');
  assert.equal(periodic.totalDownloaded, 25);
  assert.equal(periodic.newPostsProcessed, 2);
  assert.equal(periodic.portals['Reality.idnes.cz'].count, 25);
  assert.deepEqual(periodic.portals['Reality.idnes.cz'].scrapes, [18, 7]);
  assert.equal(periodic.portals['Sreality.cz'].errors.length, 1);
  assert.equal(periodic.errors.length, 1);

  assert.equal(nextChecks.length, 2);
  assert.equal(nextChecks[1], '12/24/2026 10:20:00');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, mkdtemp, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../scripts/serve.mjs';

// Focused end-to-end probe for the incremental proof contract:
//  1. a same-grade single-layer move dispatches only that layer to a Worker and
//     the cached plates still assemble the whole-drawing ticket;
//  2. swapping the two plates' stack order rebases the proof with no station
//     work, the ticket follows the new order and the crossing pick selects the
//     current upper plate;
//  3. switching sampling grade invalidates the old-grade proof for ticketing
//     and the new ticket's grade, order, coordinates and sample density match.

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, '.local');
const candidates = [
  process.env.WORKERCURVE_CHROMIUM,
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);
let executable;
for (const path of candidates) {
  if (await access(path).then(() => true, () => false)) {
    executable = path;
    break;
  }
}
if (!executable) throw new Error('Set WORKERCURVE_CHROMIUM to a local Chromium executable');

const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) throw new Error('Production build failed');

await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(out, 'incremental-browser-'));
const requests = [];
const { server, manifest, url } = await startServer(0, requests);
let context;

try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: true,
    downloadsPath: out,
    acceptDownloads: true,
    viewport: { width: 1480, height: 1000 },
  });
  context.setDefaultTimeout(30000);

  // Record every {kind:'work'} message the page posts to a module worker.
  await context.addInitScript(() => {
    window.__workDispatches = [];
    const OriginalWorker = window.Worker;
    const PatchedWorker = function (workerUrl, options) {
      const worker = new OriginalWorker(workerUrl, options);
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message, transfer) => {
        if (message && message.kind === 'work') {
          window.__workDispatches.push({
            layerId: message.job.layerId,
            runId: message.job.runId,
            order: message.job.order,
            quality: message.job.quality,
          });
        }
        return post(message, transfer);
      };
      return worker;
    };
    PatchedWorker.prototype = OriginalWorker.prototype;
    window.Worker = PatchedWorker;
  });

  const page = context.pages()[0] ?? await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const waitNotice = text => page.waitForFunction(
    value => document.getElementById('studio-notice').textContent === value, text,
  );
  const trace = async () => {
    await page.locator('#trace-drawing').click();
    await waitNotice('Tracing complete');
  };
  const workLog = () => page.evaluate(() => window.__workDispatches.slice());
  const workCount = () => page.evaluate(() => window.__workDispatches.length);
  const downloadJson = async (buttonLabel, name) => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: buttonLabel, exact: true }).click();
    const file = await pending;
    const path = join(profile, name + '.json');
    await file.saveAs(path);
    return JSON.parse(await readFile(path, 'utf8'));
  };
  const contours = name => downloadJson('Download contours', name);
  const timing = name => downloadJson('Save timing record', name);
  const gateEnabled = () => page.locator('#issue-ticket').isEnabled();
  const backToDrawing = () => page.getByRole('button', { name: 'Back to drawing', exact: true }).click();
  const clickCrossing = async () => {
    const board = page.locator('canvas');
    const box = await board.boundingBox();
    await board.click({ position: { x: box.width / 2, y: box.height / 2 } });
  };

  await page.goto(url, { waitUntil: 'networkidle' });
  assert.equal(await page.title(), 'WorkerCurve · Tracing bench');
  assert.deepEqual(pageErrors, []);
  assert.equal(await gateEnabled(), false);

  // Canonical two-layer crossing sample, Module workers at Press grade.
  await page.locator('#drawing-sample').selectOption('register');
  assert.equal(await page.locator('#grade').evaluate(el => el.value), 'press');
  assert.equal(await page.locator('#lane').evaluate(el => el.value), 'worker');

  // ---- Initial two-layer proof: both plates are dispatched. ----
  await trace();
  let dispatches = await workLog();
  assert.deepEqual(dispatches.map(item => item.layerId), ['ochre', 'lake']);
  assert.ok(dispatches.every(item => item.quality === 'press'));
  const initialRunId = dispatches[0].runId;
  assert.equal(await gateEnabled(), true);

  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 1');
  const firstTicket = await contours('inc-first');
  assert.equal(firstTicket.grade, 'press');
  assert.deepEqual(firstTicket.cuts.map(cut => cut.plate), ['ochre', 'lake']);
  assert.deepEqual(firstTicket.cuts.map(cut => cut.stroke), ['horizontal', 'upright']);
  assert.equal(firstTicket.cuts[0].points[0][0], 18);
  assert.equal(firstTicket.cuts[0].points.length, 17);
  await backToDrawing();

  // ---- Scenario 1: translate only ochre by one nudge (2 mm). ----
  await page.locator('[data-plate-id="ochre"]').click();
  const countBeforeMove = await workCount();
  await page.getByRole('button', { name: '→', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('issue-ticket').disabled === true);
  assert.equal(await page.locator('#cut-gate').textContent(), 'Trace the current drawing at the selected grade');
  assert.equal(await workCount(), countBeforeMove, 'the edit itself must not dispatch anything');

  // The already-issued whole-drawing ticket is immutable and still downloadable.
  const unchangedTicket = await contours('inc-unchanged');
  assert.deepEqual(unchangedTicket, firstTicket);

  // Incremental trace: only the moved layer reaches a station.
  await trace();
  dispatches = (await workLog()).slice(countBeforeMove);
  assert.deepEqual(dispatches.map(item => item.layerId), ['ochre']);
  assert.notEqual(dispatches[0].runId, initialRunId);
  assert.equal(dispatches[0].quality, 'press');

  const incrementalRow = await timing('inc-incremental-timing');
  assert.equal(incrementalRow.runId, dispatches[0].runId);
  assert.equal(incrementalRow.stations.workerReplies, 1);
  assert.equal(incrementalRow.stations.slots.reduce((n, slot) => n + slot.plates, 0), 1);
  assert.equal(incrementalRow.samples, 34, 'the assembled proof still covers both plates');

  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 2');
  const revisedTicket = await contours('inc-revised');
  assert.deepEqual(revisedTicket.cuts.map(cut => cut.plate), ['ochre', 'lake']);
  assert.deepEqual(revisedTicket.cuts.map(cut => cut.stroke), ['horizontal', 'upright']);
  assert.equal(revisedTicket.cuts[0].points[0][0], 20, 'moved coordinate is in the new ticket');
  assert.deepEqual(pageErrors, []);
  await backToDrawing();

  // ---- Scenario 2: swap stacking order only -> no recompute. ----
  await page.locator('[data-plate-id="lake"]').click();
  const countBeforeSwap = await workCount();
  await page.getByRole('button', { name: 'Lower plate', exact: true }).click();
  assert.equal(await workCount(), countBeforeSwap, 'order swap must not send work to a station');
  await page.waitForFunction(() => document.getElementById('issue-ticket').disabled === false);

  // Clicking the crossing selects the current upper plate (ochre after swap).
  await clickCrossing();
  await page.waitForFunction(() =>
    document.querySelector('[data-plate-id="ochre"]')?.getAttribute('aria-pressed') === 'true');
  assert.equal(
    await page.locator('[data-plate-id="lake"]').getAttribute('aria-pressed'),
    'false',
  );

  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 3');
  const swappedTicket = await contours('inc-swapped');
  assert.deepEqual(swappedTicket.cuts.map(cut => cut.plate), ['lake', 'ochre']);
  assert.deepEqual(swappedTicket.cuts.map(cut => cut.stroke), ['upright', 'horizontal']);
  assert.equal(swappedTicket.cuts[0].points[0][0], 80);
  assert.equal(swappedTicket.grade, 'press');
  assert.equal(swappedTicket.cuts[0].points.length, 17);
  assert.deepEqual(pageErrors, []);
  await backToDrawing();

  // ---- Scenario 3: switch grade with unchanged artwork. ----
  await page.locator('#grade').selectOption('loupe');
  await page.waitForFunction(() => document.getElementById('issue-ticket').disabled === true);
  assert.match(await page.locator('#cut-gate').textContent(), /Trace the current drawing at the selected grade/);
  const countBeforeGrade = await workCount();

  await trace();
  dispatches = (await workLog()).slice(countBeforeGrade);
  assert.deepEqual(dispatches.map(item => item.layerId), ['lake', 'ochre'],
    'new-grade trace follows the current board order and retraces every plate');
  assert.ok(dispatches.every(item => item.quality === 'loupe'));

  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 4');
  const loupeTicket = await contours('inc-loupe');
  assert.equal(loupeTicket.grade, 'loupe');
  assert.deepEqual(loupeTicket.cuts.map(cut => cut.plate), ['lake', 'ochre']);
  assert.deepEqual(loupeTicket.cuts.map(cut => cut.stroke), ['upright', 'horizontal']);
  assert.equal(loupeTicket.cuts[0].points.length, 41, 'loupe samples 40 per span plus the start');
  assert.equal(loupeTicket.cuts[1].points.length, 41);
  assert.equal(loupeTicket.cuts[0].points[0][0], 80);
  assert.equal(loupeTicket.cuts[1].points[0][0], 20, 'the earlier +2 translation is retained');

  // Historical press tickets keep their old grade/density/order evidence.
  assert.equal(firstTicket.grade, 'press');
  assert.equal(firstTicket.cuts[0].points.length, 17);
  assert.equal(swappedTicket.cuts[0].points.length, 17);
  assert.deepEqual(pageErrors, []);

  const result = {
    browser: await page.evaluate(() => navigator.userAgent),
    executable,
    platform: process.platform,
    url,
    manifest: { app: manifest.app, worker: manifest.worker },
    dispatches: await workLog(),
    checks: {
      initialOrder: ['ochre', 'lake'],
      incrementalOnly: ['ochre'],
      incrementalWorkerReplies: incrementalRow.stations.workerReplies,
      swapDispatchCount: 0,
      pickAfterSwap: 'ochre',
      swappedOrder: swappedTicket.cuts.map(cut => cut.plate),
      gradeDispatches: dispatches.map(item => ({ layerId: item.layerId, quality: item.quality })),
      loupePointCounts: loupeTicket.cuts.map(cut => cut.points.length),
    },
  };
  const target = process.argv[2] ? resolve(process.argv[2]) : join(out, 'incremental-browser-evidence.json');
  await writeFile(target, JSON.stringify(result, null, 2) + '\n');
  console.log('PASS incremental proof contract: one-layer dispatch, order-only rebase, grade boundary');
  console.log(target);
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
}

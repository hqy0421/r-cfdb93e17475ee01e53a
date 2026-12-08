import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StudioSession } from '../studio/session.js';
import { DrawingDesk } from '../artwork/editor.js';
import { registerSheet } from '../artwork/samples.js';
import { tracePlate } from '../geometry/kernel.js';
import { plateFingerprint, encodePlate } from '../geometry/packet.js';
import { PlateProofStore, rebasedProof, plateKey } from '../proof/store.js';
import { releaseDecision } from '../press/program.js';
import { contourFile } from '../press/traveller.js';

// The page clock drives a requestAnimationFrame loop; give Node a minimal
// timer-backed frame so StudioSession can be exercised without a browser.
if (!globalThis.requestAnimationFrame) {
  let nextId = 1;
  const timers = new Map();
  globalThis.requestAnimationFrame = cb => {
    const id = nextId++;
    const timer = setTimeout(() => {
      timers.delete(id);
      cb(performance.now());
    }, 0);
    timer.unref?.();
    timers.set(id, timer);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    const timer = timers.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.delete(id);
    }
  };
}

// The page clock reads document.visibilityState when closing a timing window.
if (!globalThis.document) globalThis.document = { visibilityState: 'visible' };

// A station pool that runs the real tracing kernel on the calling side and
// records exactly which plates the session dispatched to a workstation.
class RecordingStationPool {
  constructor() {
    this.calls = [];
    this.closed = false;
  }

  status() {
    return { queued: [], slots: [] };
  }

  async submit(job, getPacket, signal, progress) {
    if (signal.aborted) throw new DOMException(String(signal.reason), 'AbortError');
    const packet = getPacket();
    const result = tracePlate(packet, job.quality);
    progress?.(job.paths, job.paths);
    this.calls.push({ runId: job.runId, layerId: job.layerId, quality: job.quality });
    return {
      id: job.id,
      runId: job.runId,
      layerId: job.layerId,
      kind: 'done',
      result,
      trace: {
        mode: 'worker', slot: 1, cold: false, detached: true,
        queuedAt: 0, sentAt: 1, received: 0, ready: 1, finished: 2,
        returnedAt: 2, bytesIn: 0, bytesOut: 0, timeOrigin: 0, resources: [],
      },
    };
  }

  close() {
    this.closed = true;
  }
}

function newSession() {
  const session = new StudioSession();
  const pool = new RecordingStationPool();
  session.pool = pool;
  session.mode = 'worker';
  session.sample('register');
  return { session, pool };
}

test('plate fingerprint tracks geometry and grade boundaries', () => {
  const desk = new DrawingDesk(registerSheet());
  const [ochre, lake] = desk.document.layers;
  const original = plateFingerprint(ochre);
  assert.equal(plateFingerprint(structuredClone(ochre)), original);
  const moved = structuredClone(ochre);
  moved.strokes[0].knots[0].x += 2;
  assert.notEqual(plateFingerprint(moved), original);
  assert.notEqual(plateKey(ochre, 'press'), plateKey(ochre, 'loupe'));
  assert.ok(plateKey(lake, 'press').startsWith('lake@press#'));

  const store = new PlateProofStore();
  assert.equal(store.lookup(ochre, 'press'), null);
});

test('same-grade move of one layer dispatches only that layer and reuses the old plate for the whole ticket', async () => {
  const { session, pool } = newSession();
  const first = await session.run('worker');
  assert.deepEqual(pool.calls.map(call => call.layerId), ['ochre', 'lake']);
  assert.deepEqual(first.plates.map(plate => plate.layerId), ['ochre', 'lake']);
  const unchangedLake = first.plates[1];
  assert.equal(first.plates[0].samples[0], 18);

  session.desk.select('ochre');
  session.desk.move(2, 0);
  assert.equal(session.desk.revision, 3);
  assert.equal(session.proof, null, 'moved geometry has no cached proof');

  const dispatchAt = pool.calls.length;
  const revised = await session.run('worker');
  const incremental = pool.calls.slice(dispatchAt);
  assert.deepEqual(incremental.map(call => call.layerId), ['ochre']);
  assert.equal(incremental[0].runId, revised.runId);
  assert.deepEqual(revised.plates.map(plate => plate.layerId), ['ochre', 'lake']);
  assert.equal(revised.plates[1], unchangedLake, 'unchanged layer keeps its old proof plate');
  assert.equal(revised.plates[0].samples[0], 20, 'moved coordinate reaches the new proof');
  assert.equal(revised.samples, first.samples, 'the assembled proof still covers both plates');

  const entry = session.release();
  const contour = contourFile(entry);
  assert.deepEqual(contour.cuts.map(cut => cut.plate), ['ochre', 'lake']);
  assert.deepEqual(contour.cuts.map(cut => cut.stroke), ['horizontal', 'upright']);
  assert.equal(contour.cuts[0].points[0][0], 20);
  assert.equal(contour.grade, 'press');

  const row = session.ledger.latest();
  assert.equal(row.runId, revised.runId);
  assert.equal(row.stations.workerReplies, 1, 'timing row counts only the dispatched layer');
  assert.equal(row.stations.slots.reduce((n, slot) => n + slot.plates, 0), 1);

  session.dispose();
  assert.equal(pool.closed, true);
});

test('swapping stack order rebases the proof with no dispatch and the ticket and pick follow the new upper plate', async () => {
  const { session, pool } = newSession();
  await session.run('worker');
  const dispatches = pool.calls.length;

  const beforeSwap = session.probe(80, 50, 1);
  assert.equal(beforeSwap.layerId, 'lake');
  assert.equal(session.desk.selected, 'lake');

  session.desk.reorder(-1);
  assert.deepEqual(session.desk.document.layers.map(layer => layer.id), ['lake', 'ochre']);
  assert.equal(pool.calls.length, dispatches, 'order-only change must not retrace');
  assert.ok(session.proof, 'cached plates are rebased to the new order');
  assert.deepEqual(session.proof.plates.map(plate => plate.layerId), ['lake', 'ochre']);
  assert.equal(session.proof.revision, session.desk.revision);

  const picked = session.probe(80, 50, 1);
  assert.equal(picked.layerId, 'ochre', 'crossing pick selects the current upper plate');
  assert.equal(session.desk.selected, 'ochre');

  const gate = session.decision();
  assert.equal(gate.ok, true, gate.reason);
  const entry = session.release();
  assert.deepEqual(entry.program.byPlate.map(plate => plate.plate), ['lake', 'ochre']);
  assert.deepEqual(contourFile(entry).cuts.map(cut => cut.plate), ['lake', 'ochre']);
  assert.equal(entry.program.events.find(event => event.kind === 'cut').plate, 'lake');

  // An explicit trace after the swap still sends zero jobs: geometry is unchanged.
  const beforeTrace = pool.calls.length;
  const again = await session.run('worker');
  assert.equal(pool.calls.length, beforeTrace);
  assert.deepEqual(again.plates.map(plate => plate.layerId), ['lake', 'ochre']);

  session.dispose();
});

test('switching grade invalidates old-grade proof and the new ticket matches the new grade and order', async () => {
  const { session, pool } = newSession();
  const press = await session.run('worker');
  assert.equal(press.quality, 'press');
  assert.equal(press.plates[0].offsets[1], 17, 'press uses 16 samples per span');

  session.setQuality('loupe');
  assert.equal(session.quality, 'loupe');
  assert.equal(session.proof, null);
  // The old press result cannot be released against the newly selected grade,
  // even though the artwork revision is unchanged.
  const staleAtNewGrade = releaseDecision(press, session.desk, 'loupe');
  assert.equal(staleAtNewGrade.ok, false);
  assert.match(staleAtNewGrade.reason, /selected grade/);
  // The same proof is still a valid press-grade result for this unchanged desk.
  assert.equal(releaseDecision(press, session.desk, 'press').ok, true);
  // Through the session the gate is closed until a loupe tracing completes.
  assert.equal(session.decision().ok, false);

  const dispatchAt = pool.calls.length;
  const loupe = await session.run('worker');
  assert.deepEqual(pool.calls.slice(dispatchAt).map(call => call.layerId), ['ochre', 'lake']);
  assert.equal(loupe.quality, 'loupe');
  assert.equal(loupe.plates[0].offsets[1], 41, 'loupe uses 40 samples per span');
  assert.equal(
    loupe.plates[1].offsets[1] - loupe.plates[1].offsets[0],
    41,
  );
  assert.equal(releaseDecision(loupe, session.desk, 'loupe').ok, true);

  const entry = session.release();
  const contour = contourFile(entry);
  assert.equal(contour.grade, 'loupe');
  assert.equal(contour.cuts[0].points.length, 41);
  assert.deepEqual(contour.cuts.map(cut => cut.plate), ['ochre', 'lake']);

  session.dispose();
});

test('unchanged repeat trace and an explicit lane switch run the full plan', async () => {
  const { session, pool } = newSession();
  await session.run('worker');
  const afterFirst = pool.calls.length;

  await session.run('worker');
  assert.equal(pool.calls.length - afterFirst, 2, 'same revision repeat is a real re-trace');
  assert.equal(session.ledger.latest().stations.workerReplies, 2);

  const main = await session.run('main');
  assert.equal(main.quality, 'press');
  const row = session.ledger.latest();
  assert.equal(row.mode, 'main');
  assert.equal(row.stations.workerReplies, 0);
  assert.equal(row.stations.transferred, 0);

  session.dispose();
});

test('rebasedProof rebuilds reordered plates from the store and refuses partial coverage', () => {
  const desk = new DrawingDesk(registerSheet());
  const store = new PlateProofStore();
  assert.equal(rebasedProof(desk, 'press', store, 1), null);

  for (const layer of desk.document.layers) {
    const result = tracePlate(encodePlate(layer), 'press');
    store.remember(layer, 'press', { result, trace: { mode: 'worker' } });
  }
  const original = rebasedProof(desk, 'press', store, 2);
  assert.deepEqual(original.plates.map(plate => plate.layerId), ['ochre', 'lake']);

  desk.select('lake');
  desk.reorder(-1);
  const reordered = rebasedProof(desk, 'press', store, 3);
  assert.deepEqual(reordered.plates.map(plate => plate.layerId), ['lake', 'ochre']);
  assert.equal(reordered.revision, desk.revision);
  assert.equal(reordered.plates[0], original.plates[1], 'plate objects are reused, not re-traced');

  // A different grade has no records and must not be rebased from press plates.
  assert.equal(rebasedProof(desk, 'loupe', store, 4), null);
});

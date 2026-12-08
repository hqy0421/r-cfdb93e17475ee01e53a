import { plateFingerprint } from '../geometry/packet.js';
import { planRun } from '../execution/plan.js';
import { ProofAssembly } from './assembly.js';

// A cached tracing of one plate at one sampling grade.
//
// The key is the layer id plus the grade plus a fingerprint of the encoded
// geometry actually sent to a station. Moving a plate changes its coordinate
// bytes, so only the moved layer misses; swapping stack order changes none of
// the fingerprints, so every plate can be reused in the new order. Changing
// grade changes the key even when the artwork is untouched.
export function plateKey(layer, quality) {
  return layer.id + '@' + quality + '#' + plateFingerprint(layer);
}

export class PlateProofStore {
  constructor() {
    this.records = new Map();
  }

  get size() {
    return this.records.size;
  }

  keyFor(layer, quality) {
    return plateKey(layer, quality);
  }

  remember(layer, quality, receipt) {
    const record = {
      key: this.keyFor(layer, quality),
      layerId: layer.id,
      quality,
      plate: receipt.result,
      trace: receipt.trace ?? null,
    };
    this.records.set(record.key, record);
    return record;
  }

  lookup(layer, quality) {
    return this.records.get(this.keyFor(layer, quality)) ?? null;
  }

  // Shape a cached plate so ProofAssembly.accept validates it against the
  // current run's job identity and sample directory.
  receiptFor(job, record) {
    return {
      id: job.id,
      runId: job.runId,
      layerId: job.layerId,
      result: record.plate,
      trace: record.trace,
    };
  }

  clear() {
    this.records.clear();
  }
}

// Rebuild the whole-drawing proof for the current document without touching a
// station when every visible plate already has a matching grade proof. The
// returned plates follow the current document layer order, which is what makes
// a stack swap flow straight into the cutting ticket and the board pick.
// Returns null when any plate (or the document itself) cannot be satisfied
// from the store; the caller then needs a real tracing run.
export function rebasedProof(desk, quality, store, serial) {
  const document = desk.document;
  const plan = planRun(document, desk.revision, quality, serial);
  const assembly = new ProofAssembly(plan);
  for (const job of plan.jobs) {
    const layer = document.layers.find(item => item.id === job.layerId);
    const record = layer ? store.lookup(layer, quality) : null;
    if (!record) return null;
    assembly.accept(job, store.receiptFor(job, record));
  }
  return assembly.finish();
}

import { MAX_EMBEDDING_DIMENSIONS, MIN_EMBEDDING_DIMENSIONS } from '../config/constraints.js';

export const MIN_ANN_DIMENSIONS = MIN_EMBEDDING_DIMENSIONS;
export const MAX_ANN_DIMENSIONS = MAX_EMBEDDING_DIMENSIONS;

export const OVERLAY_JOURNAL_LIMIT = 32_768;
export const OVERLAY_KEY_LIMIT = 8_192;
export const ONLINE_RESTART_REPLAY_LIMIT = 4_096;
export const ONLINE_ROLL_AFTER = 2_048;

const MIN_ROLL_AFTER = 256;
const RESERVE_SEQ = 512;
const START_SLACK_MS = 1_000;
const WINDOW_MS = 10_000;
const MIN_WINDOW_MS = 3_000;
const SAMPLE_EVERY_MS = 500;
const BUILD_SAMPLES = 3;

export interface SourceStamp {
  readonly generation: number;
  readonly sequence: number;
}

export interface OverlayPressureSnapshot {
  readonly baseSequence: number;
  readonly deltaKeys: number;
  readonly journalEntries: number;
}

export interface OverlayThresholds {
  readonly highKeys: number;
  readonly highJournal: number;
  readonly lowKeys: number;
  readonly lowJournal: number;
}

export const DEFAULT_OVERLAY_THRESHOLDS: OverlayThresholds = Object.freeze({
  highKeys: OVERLAY_KEY_LIMIT - 256,
  highJournal: OVERLAY_JOURNAL_LIMIT - 768,
  lowKeys: 1_024,
  lowJournal: 4_096,
});

export function assertAnnDimensions(dimensions: number): void {
  if (!Number.isInteger(dimensions) || dimensions < MIN_ANN_DIMENSIONS || dimensions > MAX_ANN_DIMENSIONS) {
    throw new RangeError(`ANN index requires embedding dimensions between ${MIN_ANN_DIMENSIONS} and ${MAX_ANN_DIMENSIONS}`);
  }
}

export interface RollPlan {
  readonly rollAfter: number;
  readonly mode: 'fixed' | 'estimated';
  readonly ratePerSecond?: number;
  readonly buildMs?: number;
  readonly required?: number;
  readonly restartBudgetAtRisk?: boolean;
}

export function createOnlineRollPolicy(fixedRollAfter = ONLINE_ROLL_AFTER, restartLimit = ONLINE_RESTART_REPLAY_LIMIT) {
  const samples: Array<SourceStamp & { now: number }> = [];
  const builds: number[] = [];
  let latest: (SourceStamp & { now: number }) | undefined;

  function observe(stamp: SourceStamp, now: number): void {
    if (latest && (stamp.generation !== latest.generation || stamp.sequence < latest.sequence || now < latest.now)) {
      samples.length = 0;
    }
    latest = { ...stamp, now };
    while (samples.length > 0 && now - samples[0]!.now > WINDOW_MS) samples.shift();
    if (samples.length === 0 || now - samples[samples.length - 1]!.now >= SAMPLE_EVERY_MS) samples.push(latest);
  }

  function recordBuild(elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
    if (builds.length === BUILD_SAMPLES) builds.shift();
    builds.push(elapsedMs);
  }

  function plan(): RollPlan {
    const first = samples[0];
    const elapsed = first && latest ? latest.now - first.now : 0;
    if (!builds.length || !first || !latest || elapsed < MIN_WINDOW_MS) {
      return { rollAfter: fixedRollAfter, mode: 'fixed' };
    }
    const rate = (latest.sequence - first.sequence) / elapsed;
    const buildMs = Math.max(...builds);
    const required = Math.ceil(rate * (buildMs + START_SLACK_MS)) + RESERVE_SEQ;
    const headroom = restartLimit - required;
    const minRoll = Math.min(MIN_ROLL_AFTER, fixedRollAfter);
    return {
      rollAfter: Math.max(minRoll, Math.min(fixedRollAfter, headroom)),
      mode: 'estimated',
      ratePerSecond: rate * 1_000,
      buildMs,
      required,
      restartBudgetAtRisk: headroom < minRoll,
    };
  }

  return { observe, recordBuild, plan };
}

export function createOverlayAdmission(thresholds: OverlayThresholds = DEFAULT_OVERLAY_THRESHOLDS) {
  let hold: { readonly reason: 'keys' | 'journal'; readonly baseSequence: number } | undefined;

  return {
    defer(snapshot: OverlayPressureSnapshot | undefined, addKeys = 16, addJournal = 16): 'unavailable' | 'keys' | 'journal' | undefined {
      if (!snapshot) return 'unavailable';
      if (hold) {
        if (snapshot.baseSequence <= hold.baseSequence || snapshot.deltaKeys > thresholds.lowKeys ||
            snapshot.journalEntries > thresholds.lowJournal) {
          return hold.reason;
        }
        hold = undefined;
      }
      const reason = snapshot.deltaKeys + addKeys > thresholds.highKeys ? 'keys' :
        snapshot.journalEntries + addJournal > thresholds.highJournal ? 'journal' : undefined;
      if (reason) hold = { reason, baseSequence: snapshot.baseSequence };
      return reason;
    },
    reset(): void {
      hold = undefined;
    },
  };
}

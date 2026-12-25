import { overlayJournalLimit, overlayKeyLimit } from './delta-overlay.mjs';

export const overlayHigh = Object.freeze({ keys: overlayKeyLimit - 256, journal: overlayJournalLimit - 768 });
export const overlayLow = Object.freeze({ keys: 1_024, journal: 4_096 });

// One synchronous admission gate per drill writer. Ingress and privacy writes bypass it.
export function createOverlayAdmission() {
  let hold;
  return {
    defer(snapshot, keys, journal) {
      if (!snapshot) return 'unavailable';
      if (hold) {
        if (snapshot.baseSequence <= hold.baseSequence || snapshot.deltaKeys > overlayLow.keys ||
            snapshot.journalEntries > overlayLow.journal) return hold.reason;
        hold = undefined;
      }
      const reason = snapshot.deltaKeys + keys > overlayHigh.keys ? 'keys' :
        snapshot.journalEntries + journal > overlayHigh.journal ? 'journal' : undefined;
      if (reason) hold = { reason, baseSequence: snapshot.baseSequence };
      return reason;
    },
  };
}

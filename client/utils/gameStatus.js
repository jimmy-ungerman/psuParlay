// ESPN reports a delay, postponement, suspension or cancellation as its own
// status; the server stores it as `status_note` alongside the normal status.
const LABELS = {
  postponed: 'Postponed',
  delayed: 'Delayed',
  suspended: 'Suspended',
  canceled: 'Canceled',
};

export function statusNoteLabel(note) {
  return LABELS[note] ?? null;
}

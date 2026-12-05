/**
 * Typed error for the learning engine.
 *
 * Every pure function in `services/learning` throws this (never a bare
 * Error) so the REST layer can map `code` to an HTTP status without string
 * matching: INVALID_* are 400s, *_NOT_FOUND is a 404, the state conflicts
 * (NOT_PENDING, NOT_DONE, LATER_CYCLE_DONE, ALREADY_STARTED, UNDO_MISMATCH)
 * are 409s.
 */
export type LearningErrorCode =
  | 'INVALID_DAY'
  | 'INVALID_TIME'
  | 'INVALID_TIMEZONE'
  | 'INVALID_INSTANT'
  | 'INVALID_RANGE'
  | 'REVISION_NOT_FOUND'
  | 'MIXED_CHAIN'
  | 'NOT_PENDING'
  | 'NOT_DONE'
  | 'LATER_CYCLE_DONE'
  | 'UNDO_MISMATCH'
  | 'ALREADY_STARTED'
  | 'CATCH_UP_INVALID'
  | 'DEBRIEF_INVALID'
  /** REVISION_SCHEDULE_PLAN §3.1: a schedule the engine can't plan (the message is a sentence the UI shows). */
  | 'BAD_SCHEDULE'
  /** A repeating chain completed without its rule (a caller that forgot to pass it). */
  | 'RULE_NEEDED';

export class LearningError extends Error {
  readonly code: LearningErrorCode;

  constructor(code: LearningErrorCode, message: string) {
    super(message);
    this.name = 'LearningError';
    this.code = code;
  }
}

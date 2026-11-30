import type { Tokens, ConvLine, FileDiff } from '../../../shared/types';

export interface TranscriptModel {
  ingest(records: unknown[]): void;   // idempotent per record order; unknown records ignored
  tokens(): Tokens | null; model(): string | null; task(): string; now(): string;
  steps(): number; startedAt(): number; lastEventAt(): number;
  finished(): 'done' | 'err' | null;  // terminal state if the transcript says so
  openToolCall(): boolean;            // a tool call without result yet
  conv(): ConvLine[];                 // all lines, seq ascending
  diffs(): FileDiff[];
}

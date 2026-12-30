import type { ErrorCode } from '../../protocol/types.js';
/** Shared storage error leaf; loaders and artifact validators have no back edge. */
export class StoreError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

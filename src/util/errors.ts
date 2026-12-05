export type MediaErrorCode =
  | 'aborted'
  | 'read-failed'
  | 'invalid-mp4'
  | 'no-video-track'
  | 'unsupported-codec'
  | 'decoder-error'
  | 'permission-denied'
  | 'file-missing'
  | 'file-changed'
  | 'cache-corrupt'
  | 'export-unsupported'
  | 'invalid-state';

export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'MediaError';
  }

  static isAbort(e: unknown): boolean {
    return (
      (e instanceof MediaError && e.code === 'aborted') ||
      (e instanceof DOMException && e.name === 'AbortError')
    );
  }
}

export function abortError(reason?: unknown): MediaError {
  return new MediaError('aborted', typeof reason === 'string' ? reason : 'Operation aborted', reason);
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal.reason);
}

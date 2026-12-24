export type ErrorCode =
  | 'PROVIDER_NOT_FOUND'
  | 'ENDPOINT_NOT_FOUND'
  | 'MISSING_API_KEY'
  | 'MISSING_MODEL'
  | 'MISSING_PARAM'
  | 'INVALID_PARAM'
  | 'INVALID_PROVIDER'
  | 'MODEL_DISCOVERY_UNAVAILABLE'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'UNSUPPORTED_API_STYLE'
  | 'IO_ERROR'
  | 'FILE_EXISTS';

/** Every failure thrown by this library carries a stable machine-readable `code`. */
export class ModelConfigError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ModelConfigError';
    this.code = code;
  }
}

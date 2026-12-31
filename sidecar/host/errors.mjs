export class AppError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function fail(code, message, data) {
  throw new AppError(code, message, data);
}

export function toErrorPayload(err) {
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.data !== undefined ? { data: err.data } : {}),
    };
  }
  return { code: 'E_INTERNAL', message: err instanceof Error ? err.message : String(err) };
}

const safePayosErrorCodes = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
  'ERR_CANCELED',
  'ERR_NETWORK',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

const safePayosErrorNames = new Set([
  'APIError',
  'BadRequestError',
  'UnauthorizedError',
  'ForbiddenError',
  'NotFoundError',
  'TooManyRequestError',
  'InternalServerError',
  'ConnectionError',
  'ConnectionTimeoutError',
  'UserAbortError',
  'InvalidSignatureError',
  'WebhookError',
])

const apiErrorNames = new Set([
  'APIError',
  'BadRequestError',
  'UnauthorizedError',
  'ForbiddenError',
  'NotFoundError',
  'TooManyRequestError',
  'InternalServerError',
  'ConnectionError',
  'ConnectionTimeoutError',
  'UserAbortError',
])

export const getPayosFailureLogDetails = (error) => {
  const httpStatus = [error?.statusCode, error?.status, error?.response?.status]
    .find((status) => Number.isInteger(status) && status >= 100 && status <= 599) ?? null
  const errorName = typeof error?.name === 'string' && safePayosErrorNames.has(error.name)
    ? error.name
    : 'UNKNOWN'
  const rawCode = error?.code
  const errorCode = typeof rawCode === 'string' && safePayosErrorCodes.has(rawCode)
    ? rawCode
    : rawCode === undefined || rawCode === null
      ? null
      : 'REDACTED'
  const message = [
    'PayOS operation failed',
    httpStatus === null ? null : `HTTP ${httpStatus}`,
    errorCode === null ? null : errorCode === 'REDACTED' ? 'error code redacted' : `code ${errorCode}`,
    'provider message redacted',
  ].filter(Boolean).join('; ')

  return {
    httpStatus,
    errorName,
    businessCodePresent: apiErrorNames.has(errorName)
      && typeof error?.code === 'string'
      && error.code.length > 0,
    hasResponseData: error?.error?.data !== undefined && error.error.data !== null,
    hasDescription: typeof error?.desc === 'string' && error.desc.length > 0,
    errorCode,
    message,
  }
}

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getNewBookingPaymentMode,
  isDemoPaymentsEnabled,
} from '../payment-mode.js'
import {
  getPayosPaidRecoveryWriteState,
  isUnconfirmedGetPaidState,
} from '../payos-recovery-state.js'
import { getPayosFailureLogDetails } from '../payos-error-log.js'
import {
  MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES,
  nextPaymentPollFailureCount,
  shouldPollPayosBooking,
  shouldPollPayosRecovery,
} from '../payment-polling.js'
import { buildPayosCreatePaymentRecord } from '../payos-payment-response.js'
import {
  buildPayosReconciliationAttempt,
  getPayosWebhookResponse,
  getPayosReconciliationReceiptDisposition,
  isFullyConsistentPayosWebhookDuplicate,
  isPayosWebhookInExpirySafetyWindow,
} from '../payos-webhook-safety.js'

test('PayOS error log details retain safe status and codes but redact provider messages', () => {
  const details = getPayosFailureLogDetails({
    statusCode: 502,
    code: 'ERR_NETWORK',
    message: 'secret token https://payments.example/checkout?token=private',
    response: { status: 503, data: { apiKey: 'private' } },
  })

  assert.deepEqual(details, {
    httpStatus: 502,
    errorName: 'UNKNOWN',
    businessCodePresent: false,
    hasResponseData: false,
    hasDescription: false,
    errorCode: 'ERR_NETWORK',
    message: 'PayOS operation failed; HTTP 502; code ERR_NETWORK; provider message redacted',
  })
  assert.equal(JSON.stringify(details).includes('private'), false)
  assert.equal(JSON.stringify(details).includes('payments.example'), false)
})

test('PayOS error log details redact unrecognized codes and tolerate missing errors', () => {
  assert.deepEqual(getPayosFailureLogDetails({ code: 'sensitive-token', message: 'sensitive-token' }), {
    httpStatus: null,
    errorName: 'UNKNOWN',
    businessCodePresent: false,
    hasResponseData: false,
    hasDescription: false,
    errorCode: 'REDACTED',
    message: 'PayOS operation failed; error code redacted; provider message redacted',
  })
  assert.equal(getPayosFailureLogDetails({ code: 1234 }).errorCode, 'REDACTED')
  assert.deepEqual(getPayosFailureLogDetails(null), {
    httpStatus: null,
    errorName: 'UNKNOWN',
    businessCodePresent: false,
    hasResponseData: false,
    hasDescription: false,
    errorCode: null,
    message: 'PayOS operation failed; provider message redacted',
  })
})

test('PayOS APIError HTTP 200 exposes only safe diagnostic presence flags', () => {
  const details = getPayosFailureLogDetails({
    name: 'APIError',
    status: 200,
    code: 'PAYMENT_CODE_123',
    desc: 'Sensitive provider description',
    error: {
      code: 'PAYMENT_CODE_123',
      desc: 'Sensitive provider description',
      data: { accountNumber: '123456789', customerName: 'Sensitive customer' },
      signature: 'sensitive-signature',
    },
    message: 'HTTP 200, Sensitive provider description (code: PAYMENT_CODE_123)',
    headers: { 'x-api-key': 'sensitive-api-key' },
  })

  assert.deepEqual(details, {
    httpStatus: 200,
    errorName: 'APIError',
    businessCodePresent: true,
    hasResponseData: true,
    hasDescription: true,
    errorCode: 'REDACTED',
    message: 'PayOS operation failed; HTTP 200; error code redacted; provider message redacted',
  })
  const serialized = JSON.stringify(details)
  assert.equal(serialized.includes('PAYMENT_CODE_123'), false)
  assert.equal(serialized.includes('Sensitive provider description'), false)
  assert.equal(serialized.includes('123456789'), false)
  assert.equal(serialized.includes('Sensitive customer'), false)
  assert.equal(serialized.includes('sensitive-signature'), false)
  assert.equal(serialized.includes('sensitive-api-key'), false)
})

test('PayOS APIError without response data or description remains identifiable', () => {
  const details = getPayosFailureLogDetails({
    name: 'APIError',
    status: 200,
    code: undefined,
    desc: undefined,
    error: { data: undefined, code: undefined, desc: undefined, signature: 'secret' },
    message: 'HTTP 200, secret',
  })

  assert.deepEqual(details, {
    httpStatus: 200,
    errorName: 'APIError',
    businessCodePresent: false,
    hasResponseData: false,
    hasDescription: false,
    errorCode: null,
    message: 'PayOS operation failed; HTTP 200; provider message redacted',
  })
})

test('unknown PayOS error names are logged as UNKNOWN', () => {
  const details = getPayosFailureLogDetails({
    name: 'SensitiveErrorName',
    status: 500,
    message: 'secret',
  })

  assert.equal(details.errorName, 'UNKNOWN')
  assert.equal(JSON.stringify(details).includes('SensitiveErrorName'), false)
})

test('DEMO requires an explicit development or test environment', () => {
  assert.equal(isDemoPaymentsEnabled('development', 'true'), true)
  assert.equal(isDemoPaymentsEnabled('test', ' TRUE '), true)
  assert.equal(isDemoPaymentsEnabled('production', 'true'), false)
  assert.equal(isDemoPaymentsEnabled(undefined, 'true'), false)
  assert.equal(isDemoPaymentsEnabled('development', undefined), false)
  assert.equal(isDemoPaymentsEnabled('development', 'false'), false)
})

test('new bookings never fall back to DEMO when PayOS is unavailable', () => {
  assert.equal(getNewBookingPaymentMode(false, false), 'PAYOS')
  assert.equal(getNewBookingPaymentMode(false, true), 'DEMO')
  assert.equal(getNewBookingPaymentMode(true, true), 'PAYOS')
})

test('a PayOS GET PAID recovery preserves the unconfirmed Firestore state', () => {
  const booking = {
    status: 'pending',
    paymentStatus: 'pending',
    payosPayment: {
      orderCode: 123,
      amount: 95000,
      status: 'PENDING',
    },
  }
  const order = { status: 'PENDING', amount: 95000 }
  const writeState = getPayosPaidRecoveryWriteState(booking, order, 'link-123')

  assert.deepEqual(writeState, {
    payosPayment: {
      orderCode: 123,
      amount: 95000,
      status: 'PENDING',
      paymentLinkId: 'link-123',
    },
    paymentStatus: 'pending',
    orderStatus: 'PENDING',
  })
})

test('status-only GET PAID markers are recoverable only without transaction evidence', () => {
  const state = {
    booking: {
      status: 'pending',
      payosPayment: { status: 'PAID' },
    },
    order: { status: 'PAID' },
    bothReferencesNull: true,
    recordedAmounts: [null, null],
  }

  assert.equal(isUnconfirmedGetPaidState(state), true)
  assert.equal(isUnconfirmedGetPaidState({
    ...state,
    booking: { status: 'paid', payosPayment: { status: 'PAID' } },
  }), false)
  assert.equal(isUnconfirmedGetPaidState({
    ...state,
    bothReferencesNull: false,
  }), false)
  assert.equal(isUnconfirmedGetPaidState({
    ...state,
    recordedAmounts: [95000, null],
  }), false)
})

test('payment polling stops for terminal states but continues for pending webhook verification', () => {
  const pendingBooking = {
    status: 'pending',
    paymentMode: 'PAYOS',
    paymentStatus: 'pending',
    payosPayment: { orderCode: 123 },
  }

  assert.equal(shouldPollPayosBooking(pendingBooking), true)
  assert.equal(shouldPollPayosRecovery(pendingBooking), true)
  assert.equal(shouldPollPayosBooking({
    ...pendingBooking,
    paymentStatus: 'paid',
  }, true), true)
  for (const paymentStatus of ['failed', 'payment_creation_failed', 'cancelled', 'expired', 'refund_required']) {
    assert.equal(shouldPollPayosBooking({ ...pendingBooking, paymentStatus }), false)
    assert.equal(shouldPollPayosRecovery({ ...pendingBooking, paymentStatus }), false)
  }
  for (const status of ['paid', 'cancelled', 'expired', 'payment_failed']) {
    assert.equal(shouldPollPayosBooking({ ...pendingBooking, status }), false)
    assert.equal(shouldPollPayosRecovery({ ...pendingBooking, status }), false)
  }
})

test('payment polling pauses at the consecutive error limit and success resets the count', () => {
  let failures = 0
  for (let attempt = 1; attempt < MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES; attempt += 1) {
    failures = nextPaymentPollFailureCount(failures)
    assert.ok(failures < MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES)
  }
  failures = nextPaymentPollFailureCount(failures)
  assert.equal(failures, MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES)
  assert.equal(nextPaymentPollFailureCount(failures, true), 0)
})

test('only a verified PENDING create response retains QR and account fields', () => {
  const basePayment = {
    orderCode: 123,
    amount: 95000,
    qrCode: 'stale-qr',
    checkoutUrl: 'https://old.example',
    accountNumber: 'stale-account',
  }
  const pending = buildPayosCreatePaymentRecord(basePayment, {
    status: 'PENDING',
    orderCode: 123,
    amount: 95000,
    paymentLinkId: 'link-123',
    qrCode: 'verified-qr',
    checkoutUrl: 'https://pay.example/link-123',
    accountNumber: '123456',
  })
  assert.equal(pending.status, 'PENDING')
  assert.equal(pending.qrCode, 'verified-qr')
  assert.equal(pending.checkoutUrl, 'https://pay.example/link-123')
  assert.equal(pending.accountNumber, '123456')

  for (const status of ['PAID', 'CANCELLED', 'EXPIRED', 'FAILED', 'UNKNOWN']) {
    const record = buildPayosCreatePaymentRecord(basePayment, {
      status,
      orderCode: 123,
      amount: 95000,
      paymentLinkId: 'link-123',
      qrCode: 'unverified-qr',
      checkoutUrl: 'https://pay.example/link-123',
      accountNumber: '123456',
    })
    assert.equal(record.status, 'FAILED')
    assert.equal(record.responseValidation.reason, 'status_not_pending')
    assert.equal(record.qrCode, undefined)
    assert.equal(record.checkoutUrl, undefined)
    assert.equal(record.accountNumber, undefined)
  }

  const invalidResponses = [
    {
      createdPayment: {
        status: 'PENDING',
        orderCode: 124,
        amount: 95000,
        paymentLinkId: 'link-123',
        qrCode: 'unverified-qr',
      },
      reason: 'order_code_mismatch',
    },
    {
      createdPayment: {
        status: 'PENDING',
        orderCode: 123,
        amount: 30000,
        paymentLinkId: 'link-123',
        checkoutUrl: 'https://pay.example/link-123',
        accountNumber: '123456',
      },
      reason: 'amount_mismatch',
    },
    {
      createdPayment: {
        status: 'PENDING',
        orderCode: 123,
        amount: 95000,
        qrCode: 'unverified-qr',
      },
      reason: 'payment_link_id_missing',
    },
    {
      createdPayment: {
        status: 'PENDING',
        orderCode: 123,
        amount: 95000,
        paymentLinkId: ' link-123 ',
        qrCode: 'unverified-qr',
      },
      reason: 'payment_link_id_missing',
    },
  ]

  for (const { createdPayment, reason } of invalidResponses) {
    const invalid = buildPayosCreatePaymentRecord(basePayment, createdPayment)
    assert.equal(invalid.status, 'FAILED')
    assert.equal(invalid.responseValidation.reason, reason)
    assert.equal(invalid.qrCode, undefined)
    assert.equal(invalid.qrCodeType, undefined)
    assert.equal(invalid.checkoutUrl, undefined)
    assert.equal(invalid.bin, undefined)
    assert.equal(invalid.accountNumber, undefined)
    assert.equal(invalid.accountName, undefined)
    assert.equal(invalid.paymentLinkId, undefined)
  }

  const missingExpectedValues = buildPayosCreatePaymentRecord({}, {
    status: 'PENDING',
    orderCode: 123,
    amount: 95000,
    paymentLinkId: 'link-123',
    qrCode: 'unverified-qr',
  })
  assert.equal(missingExpectedValues.status, 'FAILED')
  assert.equal(missingExpectedValues.responseValidation.reason, 'order_code_mismatch')
  assert.equal(missingExpectedValues.qrCode, undefined)
})

test('a webhook near expiry is saved for reconciliation without claiming payment confirmation', () => {
  const now = 100000
  const nearExpiry = isPayosWebhookInExpirySafetyWindow({
    bookingStatus: 'pending',
    bookingExpiryTime: now + 5000,
    lockExpiryTimes: [now + 6000],
    locksValid: true,
    now,
    safetyMarginMs: 10000,
  })
  assert.equal(nearExpiry, true)

  const response = getPayosWebhookResponse({
    result: 'awaiting_reconciliation',
    unmatched: true,
    reason: 'expiry_safety_margin',
  })
  assert.equal(response.status, 202)
  assert.deepEqual(response.body, {
    confirmed: false,
    result: 'awaiting_reconciliation',
    reason: 'expiry_safety_margin',
    savedForReconciliation: true,
  })
  assert.equal('success' in response.body, false)
})

test('reconciliation distinguishes pending, duplicate, and evidence-missing receipts', () => {
  assert.equal(getPayosReconciliationReceiptDisposition(null), 'not_found')
  assert.equal(getPayosReconciliationReceiptDisposition({
    webhookPayload: { signature: 'signed-payload' },
  }), 'pending')
  assert.equal(getPayosReconciliationReceiptDisposition({
    webhookPayload: { signature: 'signed-payload' },
    resolvedAt: '2026-01-01T00:00:00.000Z',
  }), 'already_processed')
  assert.equal(getPayosReconciliationReceiptDisposition({
    resolvedAt: null,
  }), 'signed_payload_unavailable')

  assert.deepEqual(buildPayosReconciliationAttempt({
    adminUid: 'admin-1',
    attemptedAt: '2026-01-01T00:00:00.000Z',
    outcome: 'awaiting_reconciliation',
    reason: 'seat_lock_unavailable',
  }), {
    adminUid: 'admin-1',
    attemptedAt: '2026-01-01T00:00:00.000Z',
    outcome: 'awaiting_reconciliation',
    reason: 'seat_lock_unavailable',
  })
})

test('a fully consistent duplicate webhook is idempotent and changed evidence is not', () => {
  const booking = {
    status: 'paid',
    paymentStatus: 'paid',
    payosPayment: {
      status: 'PAID',
      transactionReference: 'ref-1',
      actualAmount: 95000,
      paymentLinkId: 'link-1',
      transactionDateTime: '2026-01-01 10:00:00',
    },
  }
  const order = {
    status: 'PAID',
    transactionReference: 'ref-1',
    actualAmount: 95000,
    paymentLinkId: 'link-1',
    transactionDateTime: '2026-01-01 10:00:00',
  }
  const duplicate = {
    booking,
    order,
    amount: 95000,
    paymentLinkId: 'link-1',
    reference: 'ref-1',
    transactionDateTime: '2026-01-01 10:00:00',
    expectedAmounts: [95000, 95000, 95000],
    recordedAmountsConflict: false,
    referencesEqualAndPresent: true,
  }

  assert.equal(isFullyConsistentPayosWebhookDuplicate(duplicate), true)
  assert.equal(isFullyConsistentPayosWebhookDuplicate({
    ...duplicate,
    amount: 30000,
  }), false)
  assert.equal(isFullyConsistentPayosWebhookDuplicate({
    ...duplicate,
    referencesEqualAndPresent: false,
  }), false)
})

test('invalid verified webhooks are distinguished from valid events awaiting reconciliation', () => {
  const pendingResponse = getPayosWebhookResponse({
    result: 'awaiting_reconciliation',
    unmatched: true,
    reason: 'expiry_safety_margin',
  })
  const invalidResponse = getPayosWebhookResponse({
    result: 'unmatched',
    unmatched: true,
    reason: 'amount_mismatch',
  })

  assert.equal(pendingResponse.body.result, 'awaiting_reconciliation')
  assert.equal(invalidResponse.body.result, 'unmatched')
  assert.equal(pendingResponse.body.confirmed, false)
  assert.equal(invalidResponse.body.confirmed, false)
  assert.equal('success' in pendingResponse.body, false)
  assert.equal('success' in invalidResponse.body, false)
})

test('expired or invalid-lock webhook state is not mislabeled as safety-window reconciliation', () => {
  const state = {
    bookingStatus: 'pending',
    bookingExpiryTime: 105000,
    lockExpiryTimes: [106000],
    locksValid: true,
    now: 100000,
    safetyMarginMs: 10000,
  }
  assert.equal(isPayosWebhookInExpirySafetyWindow(state), true)
  assert.equal(isPayosWebhookInExpirySafetyWindow({
    ...state,
    bookingExpiryTime: 99000,
  }), false)
  assert.equal(isPayosWebhookInExpirySafetyWindow({
    ...state,
    locksValid: false,
  }), false)
})

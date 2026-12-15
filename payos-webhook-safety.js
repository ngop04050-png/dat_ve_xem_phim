export const isPayosWebhookInExpirySafetyWindow = ({
  bookingStatus,
  bookingExpiryTime,
  lockExpiryTimes,
  locksValid,
  now,
  safetyMarginMs,
}) => (
  bookingStatus === 'pending'
  && locksValid
  && Number.isFinite(bookingExpiryTime)
  && bookingExpiryTime > now
  && (
    bookingExpiryTime <= now + safetyMarginMs
    || lockExpiryTimes.some((expiryTime) => (
      Number.isFinite(expiryTime)
      && expiryTime <= now + safetyMarginMs
    ))
  )
)

export const getPayosWebhookResponse = ({ result, unmatched = false, reason = null }) => {
  if (result === 'awaiting_reconciliation' || unmatched) {
    return {
      status: 202,
      body: {
        confirmed: false,
        result,
        ...(reason ? { reason } : {}),
        savedForReconciliation: true,
      },
    }
  }

  return {
    status: 200,
    body: { success: true, result },
  }
}

export const getPayosReconciliationReceiptDisposition = (receipt) => {
  if (!receipt) return 'not_found'
  if (receipt.resolvedAt || receipt.resolution) return 'already_processed'
  if (
    !receipt.webhookPayload
    || typeof receipt.webhookPayload !== 'object'
    || typeof receipt.webhookPayload.signature !== 'string'
    || !receipt.webhookPayload.signature.trim()
  ) {
    return 'signed_payload_unavailable'
  }
  return 'pending'
}

export const buildPayosReconciliationAttempt = ({
  adminUid,
  attemptedAt,
  outcome,
  reason,
}) => ({
  adminUid,
  attemptedAt,
  outcome,
  reason,
})

export const isFullyConsistentPayosWebhookDuplicate = ({
  booking,
  order,
  amount,
  paymentLinkId,
  reference,
  transactionDateTime,
  expectedAmounts,
  recordedAmountsConflict,
  referencesEqualAndPresent,
}) => (
  booking.status === 'paid'
  && booking.paymentStatus === 'paid'
  && booking.payosPayment?.status === 'PAID'
  && order.status === 'PAID'
  && referencesEqualAndPresent
  && booking.payosPayment?.transactionReference === reference
  && order.transactionReference === reference
  && booking.payosPayment?.actualAmount === amount
  && order.actualAmount === amount
  && booking.payosPayment?.paymentLinkId === paymentLinkId
  && order.paymentLinkId === paymentLinkId
  && booking.payosPayment?.transactionDateTime === transactionDateTime
  && order.transactionDateTime === transactionDateTime
  && expectedAmounts.every((expectedAmount) => expectedAmount === amount)
  && !recordedAmountsConflict
)

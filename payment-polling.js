export const MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES = 5

export const nextPaymentPollFailureCount = (currentCount, succeeded = false) => {
  if (succeeded) return 0
  const validCount = Number.isSafeInteger(currentCount) && currentCount > 0
    ? currentCount
    : 0
  return Math.min(validCount + 1, MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES)
}

export const shouldPollPayosBooking = (booking, awaitingWebhook = false) => (
  booking?.status === 'pending'
  && booking.paymentMode === 'PAYOS'
  && (['pending', 'creating'].includes(booking.paymentStatus) || awaitingWebhook)
)

export const shouldPollPayosRecovery = (booking) => (
  booking?.status === 'pending'
  && booking.paymentMode === 'PAYOS'
  && Number.isSafeInteger(booking.payosPayment?.orderCode)
  && ['pending', 'creating'].includes(booking.paymentStatus)
)

const privatePaymentFields = [
  'qrCode',
  'qrCodeType',
  'checkoutUrl',
  'bin',
  'accountNumber',
  'accountName',
]
export const buildPayosCreatePaymentRecord = (payment, createdPayment) => {
  const paymentLinkId = typeof createdPayment?.paymentLinkId === 'string'
    && createdPayment.paymentLinkId.trim() === createdPayment.paymentLinkId
    && createdPayment.paymentLinkId
    ? createdPayment.paymentLinkId
    : null
  const record = Object.fromEntries(
    Object.entries(payment || {}).filter(([field]) => !privatePaymentFields.includes(field)),
  )
  const validationReason = createdPayment?.status !== 'PENDING'
    ? 'status_not_pending'
    : !Number.isSafeInteger(payment?.orderCode)
      || createdPayment?.orderCode !== payment.orderCode
      ? 'order_code_mismatch'
      : !Number.isSafeInteger(payment?.amount)
        || createdPayment?.amount !== payment.amount
        ? 'amount_mismatch'
        : !paymentLinkId
          ? 'payment_link_id_missing'
          : null

  if (validationReason) {
    record.status = 'FAILED'
    record.responseValidation = {
      status: 'INVALID',
      reason: validationReason,
      receivedStatus: typeof createdPayment?.status === 'string'
        ? createdPayment.status.slice(0, 40)
        : null,
      receivedOrderCode: Number.isSafeInteger(createdPayment?.orderCode)
        ? createdPayment.orderCode
        : null,
      receivedAmount: Number.isSafeInteger(createdPayment?.amount)
        ? createdPayment.amount
        : null,
      paymentLinkIdPresent: Boolean(paymentLinkId),
    }
    return record
  }

  record.status = 'PENDING'
  record.paymentLinkId = paymentLinkId
  privatePaymentFields.forEach((field) => {
    const value = createdPayment[field]
    if (typeof value === 'string' && value.trim()) record[field] = value
  })

  return record
}

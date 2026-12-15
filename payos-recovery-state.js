export const getPayosPaidRecoveryWriteState = (booking, order, paymentLinkId) => ({
  payosPayment: {
    ...booking.payosPayment,
    paymentLinkId,
  },
  paymentStatus: booking.paymentStatus,
  orderStatus: order.status,
})

export const isUnconfirmedGetPaidState = ({
  booking,
  order,
  bothReferencesNull,
  recordedAmounts,
}) => (
  booking.status !== 'paid'
  && booking.payosPayment?.status === 'PAID'
  && order.status === 'PAID'
  && bothReferencesNull
  && Array.isArray(recordedAmounts)
  && recordedAmounts.every((amount) => amount === null)
)

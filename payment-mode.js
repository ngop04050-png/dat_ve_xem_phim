export const isDemoPaymentsEnabled = (nodeEnvironment, enableDemoPayments) => (
  (nodeEnvironment === 'development' || nodeEnvironment === 'test')
  && typeof enableDemoPayments === 'string'
  && enableDemoPayments.trim().toLowerCase() === 'true'
)

export const getNewBookingPaymentMode = (payosConfigured, demoPaymentsEnabled) => (
  payosConfigured || !demoPaymentsEnabled ? 'PAYOS' : 'DEMO'
)

import express from 'express'
import cors from 'cors'
import { createHash, randomInt } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { InvalidSignatureError, PayOS, WebhookError } from '@payos/node'
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'
import {
  CURRENT_SEAT_PRICE as seatPrice,
  getBookingPriceDetails,
} from './booking-price.js'
import {
  getNewBookingPaymentMode,
  isDemoPaymentsEnabled,
} from './payment-mode.js'
import {
  getPayosPaidRecoveryWriteState,
  isUnconfirmedGetPaidState,
} from './payos-recovery-state.js'
import { getPayosFailureLogDetails } from './payos-error-log.js'
import { buildPayosCreatePaymentRecord } from './payos-payment-response.js'
import {
  buildPayosReconciliationAttempt,
  getPayosWebhookResponse,
  getPayosReconciliationReceiptDisposition,
  isFullyConsistentPayosWebhookDuplicate,
  isPayosWebhookInExpirySafetyWindow,
} from './payos-webhook-safety.js'

const app = express()
const port = Number(process.env.PORT || 3001)

const envFile = new URL('./.env', import.meta.url)
if (existsSync(envFile)) {
  const envLines = readFileSync(envFile, 'utf8').split(/\r?\n/)
  for (const line of envLines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!match) continue
    const [, key, rawValue] = match
    if (!process.env[key] && rawValue) {
      const value = rawValue.replace(/^(['"])(.*)\1$/, '$2')
      process.env[key] = value
    }
  }
}

app.use(cors())
app.use(express.json({ limit: '64kb' }))

const dataset = JSON.parse(readFileSync(new URL('./data/cinepulse-vietnam-movies-20.json', import.meta.url), 'utf8'))
let movies = [...dataset.movies]
let showtimes = ['14:30', '17:00', '19:30', '21:45']
const bookingLifetimeMs = 15 * 60 * 1000
const demoPaymentMethods = new Set(['bank_transfer_demo', 'wallet_demo', 'card_demo'])
const payosCredentials = {
  clientId: process.env.PAYOS_CLIENT_ID?.trim(),
  apiKey: process.env.PAYOS_API_KEY?.trim(),
  checksumKey: process.env.PAYOS_CHECKSUM_KEY?.trim(),
}
const payosConfigured = Object.values(payosCredentials).every(Boolean)
const payosConfigurationStarted = Object.values(payosCredentials).some(Boolean)
const demoPaymentsEnabled = isDemoPaymentsEnabled(
  process.env.NODE_ENV,
  process.env.ENABLE_DEMO_PAYMENTS,
)
const paymentModeForNewBookings = getNewBookingPaymentMode(payosConfigured, demoPaymentsEnabled)
console.info('PAYOS_CLIENT_ID:', payosCredentials.clientId ? 'PRESENT' : 'MISSING')
console.info('PAYOS_API_KEY:', payosCredentials.apiKey ? 'PRESENT' : 'MISSING')
console.info('PAYOS_CHECKSUM_KEY:', payosCredentials.checksumKey ? 'PRESENT' : 'MISSING')
const payos = payosConfigured ? new PayOS(payosCredentials) : null
const frontendUrl = process.env.FRONTEND_URL || 'https://dat-ve-xem-phim-one.vercel.app'
const inMemoryBookings = new Map()
let bookingMutation = Promise.resolve()

const hasValidPoster = (movie) => {
  if (movie.isPublished === false) return false
  if (typeof movie.posterUrl !== 'string' || !movie.posterUrl.trim()) return false
  if (/^https?:\/\//i.test(movie.posterUrl)) return true
  if (movie.posterUrl.startsWith('/')) {
    return existsSync(new URL(`./public${movie.posterUrl}`, import.meta.url))
  }
  return false
}

const publishedMovies = () => movies.filter(hasValidPoster)

const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT
const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
const firebaseConfigured = Boolean(projectId || process.env.GOOGLE_APPLICATION_CREDENTIALS || serviceAccountJson)

let adminApp = null
let adminAuth = null
let firestore = null
try {
  if (firebaseConfigured) {
    adminApp = getApps()[0] || initializeApp({
      credential: serviceAccountJson ? cert(JSON.parse(serviceAccountJson)) : applicationDefault(),
      ...(projectId ? { projectId } : {}),
    })
    adminAuth = getAuth(adminApp)
    firestore = getFirestore(adminApp)
  }
} catch (error) {
  console.error('Firebase Admin không khởi tạo được:', error.code || error.message)
  adminApp = null
  adminAuth = null
  firestore = null
}

const isValidDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const localToday = () => {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const invalidTokenCodes = new Set([
  'auth/argument-error',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
])

const requireAuth = async (request, response, next) => {
  if (!adminAuth) {
    return response.status(503).json({ error: 'Dịch vụ tài khoản chưa được cấu hình trên máy chủ.' })
  }
  const authorization = request.get('authorization') || ''
  const match = authorization.match(/^Bearer (.+)$/i)
  if (!match) return response.status(401).json({ error: 'Vui lòng đăng nhập để tiếp tục.' })
  try {
    request.authUser = await adminAuth.verifyIdToken(match[1])
    return next()
  } catch (error) {
    if (invalidTokenCodes.has(error.code)) {
      return response.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' })
    }
    console.error('Không thể xác minh Firebase ID token:', error.code || error.message)
    return response.status(503).json({ error: 'Không thể xác minh tài khoản lúc này.' })
  }
}

const getAdminUids = () => new Set(
  (process.env.ADMIN_UIDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
)

const requireAdmin = (request, response, next) => {
  const claimsAdmin = request.authUser?.admin === true
  const envAdmin = getAdminUids().has(request.authUser?.uid)
  if (!claimsAdmin && !envAdmin) {
    return response.status(403).json({ error: 'Bạn không có quyền truy cập trang quản trị.' })
  }
  return next()
}

const validateSeats = (seats) => (
  Array.isArray(seats)
  && seats.length > 0
  && seats.length <= 80
  && seats.every((seat) => typeof seat === 'string' && /^[A-H](?:[1-9]|10)$/.test(seat))
  && new Set(seats).size === seats.length
)

const occupiedDefault = new Set(['A3', 'A4', 'B6', 'C2', 'C7', 'D5', 'D6', 'E1', 'F8', 'G4', 'H2', 'H3'])

const seatKey = (movieId, date, time, seat) => `${movieId}|${date}|${time}|${seat}`
const payosExpirySafetyMarginMs = 10_000
const bookingExpired = (booking) => Boolean(booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now())
const parseIsoExpiry = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return Number.NaN
  }
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
    ? timestamp
    : Number.NaN
}
const bookingWithoutPayosQr = (booking) => {
  if (!booking?.payosPayment || typeof booking.payosPayment !== 'object') return booking
  const payosPayment = { ...booking.payosPayment }
  for (const field of ['qrCode', 'qrCodeType', 'checkoutUrl', 'bin', 'accountNumber', 'accountName']) {
    delete payosPayment[field]
  }
  return { ...booking, payosPayment }
}

const hasRecordedPayosTransaction = (booking, order) => (
  booking.status === 'paid'
  || booking.paymentStatus === 'paid'
  || booking.payosPayment?.status === 'PAID'
  || order?.status === 'PAID'
  || Boolean(booking.payosPayment?.transactionReference)
  || Boolean(order?.transactionReference)
  || (booking.payosPayment?.actualAmount !== undefined && booking.payosPayment.actualAmount !== null)
  || (order?.actualAmount !== undefined && order.actualAmount !== null)
)

const cancelPayosPaymentLink = async (booking, cancellationReason, { allowExpiringPending = false } = {}) => {
  const payment = booking?.payosPayment
  const orderCode = payment?.orderCode
  if (!firestore || !payos || !Number.isSafeInteger(orderCode) || orderCode <= 0) {
    return { confirmed: false, skipped: true }
  }

  const bookingReference = firestore.collection('bookings').doc(booking.id)
  const orderReference = firestore.collection('payos_orders').doc(String(orderCode))
  let canCancel
  try {
    canCancel = await firestore.runTransaction(async (transaction) => {
      const [bookingDocument, orderDocument] = await Promise.all([
        transaction.get(bookingReference),
        transaction.get(orderReference),
      ])
      if (!bookingDocument.exists || !orderDocument.exists) return false
      const currentBooking = bookingDocument.data()
      const order = orderDocument.data()
      if (order.status === 'CANCELLED' && order.cancellationStatus === 'CONFIRMED') return false
      const expiryTime = parseIsoExpiry(currentBooking.expiresAt)
      const bookingIsClosed = ['cancelled', 'expired'].includes(currentBooking.status)
      const bookingIsExpiring = allowExpiringPending
        && currentBooking.status === 'pending'
        && Number.isFinite(expiryTime)
        && expiryTime <= Date.now() + payosExpirySafetyMarginMs
      if (
        currentBooking.paymentMode !== 'PAYOS'
        || currentBooking.payosPayment?.orderCode !== orderCode
        || order.bookingId !== bookingDocument.id
        || order.uid !== currentBooking.uid
        || (!bookingIsClosed && !bookingIsExpiring)
        || hasRecordedPayosTransaction(currentBooking, order)
      ) {
        return false
      }
      const bookingLinkId = currentBooking.payosPayment?.paymentLinkId
      const orderLinkId = order.paymentLinkId
      return !bookingLinkId || !orderLinkId || bookingLinkId === orderLinkId
    })
  } catch (error) {
    console.error('Không thể xác minh booking/order trước khi hủy payment link:', error.code || error.message, orderCode)
    return false
  }
  if (!canCancel) {
    console.error('Không thể hủy payment link PayOS: booking/order không đủ điều kiện hoặc cần đối soát.', orderCode)
    return { confirmed: false, skipped: true }
  }

  let payosResult = null
  let cancellationErrorCode = null
  try {
    payosResult = await payos.paymentRequests.cancel(orderCode, cancellationReason)
  } catch (error) {
    cancellationErrorCode = String(error.code || 'PAYOS_CANCEL_FAILED').slice(0, 100)
  }
  const confirmed = payosResult?.status === 'CANCELLED'
  const attemptedAt = new Date().toISOString()

  try {
    await firestore.runTransaction(async (transaction) => {
      const [bookingDocument, orderDocument] = await Promise.all([
        transaction.get(bookingReference),
        transaction.get(orderReference),
      ])
      if (!bookingDocument.exists || !orderDocument.exists) return
      const currentBooking = bookingDocument.data()
      const order = orderDocument.data()
      const expiryTime = parseIsoExpiry(currentBooking.expiresAt)
      const bookingIsClosed = ['cancelled', 'expired'].includes(currentBooking.status)
      const bookingIsExpiring = allowExpiringPending
        && currentBooking.status === 'pending'
        && Number.isFinite(expiryTime)
        && expiryTime <= Date.now() + payosExpirySafetyMarginMs
      if (
        currentBooking.paymentMode !== 'PAYOS'
        || currentBooking.payosPayment?.orderCode !== orderCode
        || order.bookingId !== bookingDocument.id
        || order.uid !== currentBooking.uid
        || (!bookingIsClosed && !bookingIsExpiring)
      ) {
        return
      }
      if (hasRecordedPayosTransaction(currentBooking, order)) return

      const update = {
        cancellationStatus: confirmed ? 'CONFIRMED' : 'NOT_CONFIRMED',
        cancellationAttemptedAt: attemptedAt,
        cancellationPayosStatus: payosResult?.status || null,
        cancellationErrorCode,
        updatedAt: attemptedAt,
      }
      if (
        confirmed
        && !['REFUND_REQUIRED', 'AMOUNT_MISMATCH'].includes(order.status)
      ) {
        update.status = 'CANCELLED'
        update.cancelledAt = attemptedAt
      }
      transaction.update(orderReference, update)
    })
  } catch (error) {
    console.error('Không thể lưu kết quả hủy payment link PayOS:', error.code || error.message, orderCode)
  }

  if (!confirmed) {
    console.error(
      'PayOS chưa xác nhận hủy payment link; giữ nguyên trạng thái giao dịch để đối soát.',
      cancellationErrorCode || payosResult?.status || 'unknown',
      orderCode,
    )
  }
  return { confirmed, payosStatus: payosResult?.status || null }
}

const expireBookingIfDue = async (bookingId) => {
  if (!firestore) return false
  const bookingReference = firestore.collection('bookings').doc(bookingId)
  return firestore.runTransaction(async (transaction) => {
    const document = await transaction.get(bookingReference)
    if (!document.exists) return false
    const booking = { id: document.id, ...document.data() }
    const orderCode = booking.payosPayment?.orderCode
    const orderReference = Number.isSafeInteger(orderCode) && orderCode > 0
      ? firestore.collection('payos_orders').doc(String(orderCode))
      : null
    const orderDocument = orderReference ? await transaction.get(orderReference) : null
    const order = orderDocument?.exists ? orderDocument.data() : null
    const expiryTime = parseIsoExpiry(booking.expiresAt)
    if (
      !Number.isFinite(expiryTime)
      || expiryTime > Date.now()
      || hasRecordedPayosTransaction(booking, order)
      || ['cancelled', 'expired'].includes(booking.status)
    ) {
      return false
    }

    const lockReferences = validateSeats(booking.seats)
      ? booking.seats.map((seat) => firestore.collection('seat_locks')
        .doc(seatKey(booking.movieId, booking.date, booking.time, seat)))
      : []
    const locks = await Promise.all(lockReferences.map((reference) => transaction.get(reference)))
    if (expiryTime > Date.now()) return false

    const updatedAt = new Date().toISOString()
    transaction.update(bookingReference, {
      status: 'expired',
      paymentStatus: 'expired',
      updatedAt,
    })
    locks.forEach((lock, index) => {
      if (lock.exists && lock.data().bookingId === booking.id) {
        transaction.delete(lockReferences[index])
      }
    })

    return true
  })
}

    const recordPayosReconciliationAttempt = async ({
      eventReference,
      adminUid,
      outcome,
      reason,
    }) => firestore.runTransaction(async (transaction) => {
      const eventDocument = await transaction.get(eventReference)
      if (!eventDocument.exists) return false
      const event = eventDocument.data()
      if (event.resolvedAt || event.resolution) return false
      transaction.update(eventReference, {
        lastReconciliation: buildPayosReconciliationAttempt({
          adminUid,
          attemptedAt: new Date().toISOString(),
          outcome,
          reason,
        }),
      })
      return true
    })

    app.get('/api/admin/payos/reconciliation', requireAuth, requireAdmin, async (request, response) => {
      if (!firestore) return response.status(503).json({ error: 'Firestore chưa được cấu hình.' })
      try {
        const unmatchedGroups = firestore.collection('payos_webhook_unmatched')
        let query = unmatchedGroups
          .orderBy('firstReceivedAt', 'desc')
          .limit(50)
        if (request.query.cursor) {
          if (!/^[a-f0-9]{64}$/.test(request.query.cursor)) {
            return response.status(400).json({ error: 'Cursor đối soát không hợp lệ.' })
          }
          const cursorDocument = await unmatchedGroups.doc(request.query.cursor).get()
          if (!cursorDocument.exists) {
            return response.status(400).json({ error: 'Cursor đối soát không tồn tại.' })
          }
          query = query.startAfter(cursorDocument)
        }
        const groups = await query.get()
        const eventSnapshots = await Promise.all(groups.docs.map((group) => (
          group.ref.collection('events').orderBy('receivedAt', 'desc').get()
        )))
        const receipts = eventSnapshots.flatMap((snapshot, index) => (
          snapshot.docs.flatMap((eventDocument) => {
            const event = eventDocument.data()
            const disposition = getPayosReconciliationReceiptDisposition(event)
            if (!['pending', 'signed_payload_unavailable'].includes(disposition)) return []
            const { webhookPayload, ...safeEvent } = event
            return [{
              groupId: groups.docs[index].id,
              eventId: eventDocument.id,
              ...safeEvent,
              signedPayloadAvailable: Boolean(webhookPayload),
            }]
          })
        ))
        return response.json({
          receipts,
          nextCursor: groups.docs.length === 50 ? groups.docs[groups.docs.length - 1].id : null,
        })
      } catch (error) {
        console.error('PayOS reconciliation receipt loading failed:', {
          stage: 'admin_reconciliation_list',
          ...getPayosFailureLogDetails(error),
        })
        return response.status(500).json({ error: 'Không thể tải danh sách đối soát PayOS.' })
      }
    })

    app.post(
      '/api/admin/payos/reconciliation/:groupId/:eventId',
      requireAuth,
      requireAdmin,
      async (request, response) => {
        if (!firestore || !payos) {
          return response.status(503).json({ error: 'PayOS hoặc Firestore chưa được cấu hình.' })
        }
        const { groupId, eventId } = request.params
        if (!/^[a-f0-9]{64}$/.test(groupId) || !/^[a-f0-9]{64}$/.test(eventId)) {
          return response.status(400).json({ error: 'Mã receipt đối soát không hợp lệ.' })
        }

        const groupReference = firestore.collection('payos_webhook_unmatched').doc(groupId)
        const eventReference = groupReference.collection('events').doc(eventId)
        try {
          const source = await firestore.runTransaction(async (transaction) => {
            const [groupDocument, eventDocument] = await Promise.all([
              transaction.get(groupReference),
              transaction.get(eventReference),
            ])
            if (!groupDocument.exists || !eventDocument.exists) return { disposition: 'not_found' }
            const event = eventDocument.data()
            const disposition = getPayosReconciliationReceiptDisposition(event)
            if (disposition === 'signed_payload_unavailable') {
              transaction.update(eventReference, {
                lastReconciliation: buildPayosReconciliationAttempt({
                  adminUid: request.authUser.uid,
                  attemptedAt: new Date().toISOString(),
                  outcome: 'awaiting_reconciliation',
                  reason: 'signed_payload_unavailable',
                }),
              })
            }
            return { disposition, event }
          })

          if (source.disposition === 'not_found') {
            return response.status(404).json({ error: 'Không tìm thấy receipt đối soát.' })
          }
          if (source.disposition === 'already_processed') {
            return response.json({ confirmed: false, result: 'duplicate', alreadyProcessed: true })
          }
          if (source.disposition === 'signed_payload_unavailable') {
            return response.status(409).json({
              confirmed: false,
              result: 'awaiting_reconciliation',
              reason: 'signed_payload_unavailable',
            })
          }

          let verifiedData
          try {
            verifiedData = await payos.webhooks.verify(source.event.webhookPayload)
          } catch (error) {
            await recordPayosReconciliationAttempt({
              eventReference,
              adminUid: request.authUser.uid,
              outcome: 'awaiting_reconciliation',
              reason: 'signature_verification_failed',
            })
            console.error('PayOS reconciliation signature verification failed:', {
              stage: 'admin_reconciliation_signature_verification',
              ...getPayosFailureLogDetails(error),
            })
            return response.status(409).json({
              confirmed: false,
              result: 'awaiting_reconciliation',
              reason: 'signature_verification_failed',
            })
          }

          const identity = buildPayosWebhookIdentity(verifiedData)
          if (
            identity.groupId !== groupId
            || identity.payloadHash !== eventId
            || canonicalizePayosAuditPayload(source.event.auditPayload) !== identity.payloadJson
          ) {
            await recordPayosReconciliationAttempt({
              eventReference,
              adminUid: request.authUser.uid,
              outcome: 'awaiting_reconciliation',
              reason: 'receipt_identity_mismatch',
            })
            return response.status(409).json({
              confirmed: false,
              result: 'awaiting_reconciliation',
              reason: 'receipt_identity_mismatch',
            })
          }

          const internalResponse = {
            statusCode: 200,
            status(statusCode) {
              this.statusCode = statusCode
              return this
            },
            json(body) {
              this.body = body
              return this
            },
          }
          await handlePayosWebhook({
            body: source.event.webhookPayload,
            isPayosAdminReconciliation: true,
            payosReconciliationAdminUid: request.authUser.uid,
          }, internalResponse)
          return response.status(internalResponse.statusCode).json(internalResponse.body)
        } catch (error) {
          console.error('PayOS reconciliation processing failed:', {
            stage: 'admin_reconciliation_processing',
            ...getPayosFailureLogDetails(error),
          })
          return response.status(500).json({ error: 'Không thể xử lý đối soát PayOS lúc này.' })
        }
      },
    )

const paymentReturnUrl = (bookingId, result) => {
  const url = new URL('/payment-return', frontendUrl)
  url.searchParams.set('bookingId', bookingId)
  url.searchParams.set('result', result)
  return url.toString()
}

const getOccupiedSeats = async (movieId, date, time) => {
  const occupied = new Set(occupiedDefault)
  if (firestore) {
    const snapshot = await firestore.collection('bookings')
      .where('movieId', '==', String(movieId))
      .where('date', '==', date)
      .where('time', '==', time)
      .get()
    snapshot.docs.forEach((document) => {
      const booking = document.data()
      const bookingHasExpired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
      if (!['cancelled', 'expired'].includes(booking.status) && !bookingHasExpired) {
        (booking.seats || []).forEach((seat) => occupied.add(seat))
      }
    })
    const lockSnapshot = await firestore.collection('seat_locks').get()
    lockSnapshot.docs.forEach((document) => {
      const lock = document.data()
      const lockHasExpired = lock.expiresAt && Date.parse(lock.expiresAt) <= Date.now()
      if (lock.movieId === String(movieId) && lock.date === date && lock.time === time && !lockHasExpired) {
        occupied.add(document.id.split('|').pop())
      }
    })
  } else {
    for (const booking of inMemoryBookings.values()) {
      const bookingHasExpired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
      if (booking.movieId === String(movieId) && booking.date === date && booking.time === time
        && !['cancelled', 'expired'].includes(booking.status) && !bookingHasExpired) {
        (booking.seats || []).forEach((seat) => occupied.add(seat))
      }
    }
  }
  return [...occupied]
}

app.get('/api/movies', (_request, response) => {
  response.json(publishedMovies())
})

app.get('/api/config/firebase', (_request, response) => {
  response.json({
    frontendNeedsConfiguration: !firebaseConfigured,
    adminConfigured: Boolean(adminAuth && firestore),
    firestoreConfigured: Boolean(firestore),
  })
})

app.get('/api/showtimes/:movieId', (request, response) => {
  const movie = publishedMovies().find((item) => String(item.id) === String(request.params.movieId))
  if (!movie) return response.status(404).json({ error: 'Không tìm thấy phim.' })
  const dates = []
  const today = new Date(`${localToday()}T12:00:00`)
  for (let offset = 0; offset < 14; offset += 1) {
    const date = new Date(today)
    date.setDate(today.getDate() + offset)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    dates.push({ value: key, showtimes })
  }
  return response.json({ movieId: movie.id, dates })
})

app.get('/api/seats/:movieId', async (request, response) => {
  const { date, time } = request.query
  if (!isValidDate(date) || date < localToday() || !showtimes.includes(time)) {
    return response.status(400).json({ error: 'Ngày hoặc suất chiếu không hợp lệ.' })
  }
  try {
    const occupied = await getOccupiedSeats(request.params.movieId, date, time)
    return response.json({ occupied, seatPrice })
  } catch (error) {
    console.error('Không thể tải sơ đồ ghế:', error.code || error.message)
    return response.status(500).json({ error: 'Không thể kiểm tra ghế lúc này.' })
  }
})

app.get('/api/bookings/me', requireAuth, async (request, response) => {
  try {
    let bookings
    if (firestore) {
      const snapshot = await firestore.collection('bookings').where('uid', '==', request.authUser.uid).get()
      bookings = snapshot.docs.map((document) => ({ id: document.id, ...document.data() }))
    } else {
      bookings = [...inMemoryBookings.values()].filter((booking) => booking.uid === request.authUser.uid)
    }
    bookings.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    return response.json(bookings.map(bookingWithoutPayosQr))
  } catch (error) {
    console.error('Không thể tải lịch sử đặt vé:', error.code || error.message)
    return response.status(500).json({ error: 'Không thể tải lịch sử đặt vé lúc này.' })
  }
})

app.get('/api/bookings/:id', requireAuth, async (request, response) => {
  try {
    let booking
    if (firestore) {
      const reference = firestore.collection('bookings').doc(request.params.id)
      booking = await firestore.runTransaction(async (transaction) => {
        const document = await transaction.get(reference)
        if (!document.exists) return null
        const current = { id: document.id, ...document.data() }
        if (current.uid !== request.authUser.uid && request.authUser.admin !== true && !getAdminUids().has(request.authUser.uid)) {
          return current
        }
        if (!['pending', 'payment_failed'].includes(current.status) || !bookingExpired(current)) return current

        const lockReferences = current.seats.map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(current.movieId, current.date, current.time, seat)))
        const locks = await Promise.all(lockReferences.map((lockReference) => transaction.get(lockReference)))
        const expiredAt = new Date().toISOString()
        const updated = { ...current, status: 'expired', paymentStatus: 'expired', updatedAt: expiredAt }
        transaction.update(reference, { status: 'expired', paymentStatus: 'expired', updatedAt: expiredAt })
        locks.forEach((lock, index) => {
          if (lock.exists && lock.data().bookingId === current.id) transaction.delete(lockReferences[index])
        })
        return updated
      })
    } else {
      booking = inMemoryBookings.get(request.params.id)
      if (booking && booking.uid === request.authUser.uid
        && ['pending', 'payment_failed'].includes(booking.status) && bookingExpired(booking)) {
        booking = { ...booking, status: 'expired', paymentStatus: 'expired', updatedAt: new Date().toISOString() }
        inMemoryBookings.set(booking.id, booking)
      }
    }
    if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    if (booking.uid !== request.authUser.uid && request.authUser.admin !== true && !getAdminUids().has(request.authUser.uid)) {
      return response.status(403).json({ error: 'Bạn không có quyền xem vé này.' })
    }
    return response.json(bookingWithoutPayosQr(booking))
  } catch (error) {
    console.error('Không thể tải chi tiết vé:', error.code || error.message)
    return response.status(500).json({ error: 'Không thể tải chi tiết vé.' })
  }
})

app.delete('/api/bookings/:id', requireAuth, async (request, response) => {
  try {
    if (firestore) {
      const reference = firestore.collection('bookings').doc(request.params.id)
      const result = await firestore.runTransaction(async (transaction) => {
        const document = await transaction.get(reference)
        if (!document.exists) return { status: 404, body: { error: 'Không tìm thấy vé.' } }
        const booking = { id: document.id, ...document.data() }
        if (booking.uid !== request.authUser.uid) {
          return { status: 403, body: { error: 'Bạn không có quyền hủy vé này.' } }
        }
        if (booking.status === 'paid') {
          return { status: 409, body: { error: 'Vé đã thanh toán, không thể hủy tại bước này.' } }
        }
        if (['cancelled', 'expired'].includes(booking.status)) return { status: 200, body: booking }

        const lockRefs = booking.seats.map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(booking.movieId, booking.date, booking.time, seat)))
        const locks = await Promise.all(lockRefs.map((lockReference) => transaction.get(lockReference)))
        const expired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
        const updated = {
          status: expired ? 'expired' : 'cancelled',
          paymentStatus: expired ? 'expired' : 'cancelled',
          updatedAt: new Date().toISOString(),
        }
        transaction.update(reference, updated)
        locks.forEach((lock, index) => {
          if (lock.exists && lock.data().bookingId === booking.id) transaction.delete(lockRefs[index])
        })
        return { status: 200, body: { ...booking, ...updated } }
      })
      if (result.status === 200 && result.body.paymentMode === 'PAYOS') {
        await cancelPayosPaymentLink(result.body, 'Booking cancelled by customer')
      }
      return response.status(result.status).json(bookingWithoutPayosQr(result.body))
    }

    const booking = inMemoryBookings.get(request.params.id)
    if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    if (booking.uid !== request.authUser.uid) return response.status(403).json({ error: 'Bạn không có quyền hủy vé này.' })
    if (booking.status === 'paid') return response.status(409).json({ error: 'Vé đã thanh toán, không thể hủy tại bước này.' })
    if (['cancelled', 'expired'].includes(booking.status)) return response.json(bookingWithoutPayosQr(booking))
    const expired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
    const updated = {
      ...booking,
      status: expired ? 'expired' : 'cancelled',
      paymentStatus: expired ? 'expired' : 'cancelled',
      updatedAt: new Date().toISOString(),
    }
    inMemoryBookings.set(booking.id, updated)
    if (['cancelled', 'expired'].includes(updated.status) && updated.paymentMode === 'PAYOS') {
      await cancelPayosPaymentLink(updated, 'Booking cancelled by customer')
    }
    return response.json(bookingWithoutPayosQr(updated))
  } catch (error) {
    console.error('Không thể hủy vé:', error.code || error.message)
    return response.status(500).json({ error: 'Không thể hủy vé lúc này.' })
  }
})

app.post('/api/bookings', requireAuth, async (request, response) => {
  const { movieId, date, time, seats } = request.body || {}
  const movie = publishedMovies().find((item) => String(item.id) === String(movieId))
  if (!movie) return response.status(400).json({ error: 'Phim không hợp lệ.' })
  if (!isValidDate(date) || date < localToday()) return response.status(400).json({ error: 'Ngày chiếu không hợp lệ.' })
  if (!showtimes.includes(time)) return response.status(400).json({ error: 'Suất chiếu không hợp lệ.' })
  if (!validateSeats(seats)) return response.status(400).json({ error: 'Danh sách ghế không hợp lệ.' })

  const result = await (bookingMutation = bookingMutation.then(async () => {
    const occupied = await getOccupiedSeats(movieId, date, time)
    const conflict = seats.find((seat) => occupied.includes(seat))
    if (conflict) return { status: 409, body: { error: `Ghế ${conflict} vừa được người khác đặt.` } }

    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + bookingLifetimeMs).toISOString()
    const booking = {
      uid: request.authUser.uid,
      email: request.authUser.email || null,
      movieId: String(movie.id),
      movieTitle: movie.title,
      posterUrl: movie.posterUrl,
      date,
      time,
      seats,
      seatPrice,
      total: seats.length * seatPrice,
      cinemaName: 'CINEPULSE Landmark',
      roomName: 'Rạp 5',
      status: 'pending',
      paymentStatus: 'not_started',
      paymentMode: paymentModeForNewBookings,
      createdAt: createdAt.toISOString(),
      expiresAt,
      updatedAt: createdAt.toISOString(),
    }

    if (firestore) {
      const document = firestore.collection('bookings').doc()
      await firestore.runTransaction(async (transaction) => {
        const seatRefs = seats.map((seat) => firestore.collection('seat_locks').doc(seatKey(movieId, date, time, seat)))
        const seatDocuments = await Promise.all(seatRefs.map((reference) => transaction.get(reference)))
        const conflictSeat = seatDocuments.findIndex((seatDocument) => {
          if (!seatDocument.exists) return false
          const lockExpiresAt = seatDocument.data().expiresAt
          return !lockExpiresAt || Date.parse(lockExpiresAt) > Date.now()
        })
        if (conflictSeat >= 0) {
          throw Object.assign(new Error('Seat conflict'), { statusCode: 409, seat: seats[conflictSeat] })
        }
        const expiredLocks = seatDocuments
          .map((seatDocument, index) => seatDocument.exists ? { document: seatDocument, reference: seatRefs[index] } : null)
          .filter(Boolean)
        const oldBookingRefs = expiredLocks
          .map(({ document: seatDocument }) => seatDocument.data().bookingId)
          .filter(Boolean)
          .map((bookingId) => firestore.collection('bookings').doc(bookingId))
        const oldBookingDocuments = await Promise.all(oldBookingRefs.map((reference) => transaction.get(reference)))
        oldBookingDocuments.forEach((oldBooking, index) => {
          if (oldBooking.exists && ['pending', 'payment_failed'].includes(oldBooking.data().status)) {
            transaction.update(oldBookingRefs[index], {
              status: 'expired',
              paymentStatus: 'expired',
              updatedAt: new Date().toISOString(),
            })
          }
        })
        expiredLocks.forEach(({ reference }) => transaction.delete(reference))
        transaction.set(document, booking)
        seatRefs.forEach((reference) => transaction.set(reference, {
          bookingId: document.id,
          uid: request.authUser.uid,
          movieId: String(movie.id),
          date,
          time,
          createdAt: booking.createdAt,
          expiresAt,
        }))
      }).catch((error) => {
        if (error.statusCode === 409) throw error
        throw error
      })
      return { status: 201, body: { id: document.id, ...booking } }
    }
    const id = `CP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`
    inMemoryBookings.set(id, { id, ...booking })
    return { status: 201, body: { id, ...booking } }
  }).catch((error) => {
    if (error.statusCode === 409) {
      return { status: 409, body: { error: `Ghế ${error.seat} vừa được người khác đặt.` } }
    }
    console.error('Không thể tạo vé:', error.code || error.message)
    return { status: 500, body: { error: 'Không thể lưu vé lúc này. Vui lòng thử lại.' } }
  }))
  return response.status(result.status).json(bookingWithoutPayosQr(result.body))
})

app.post('/api/bookings/:id/payment/payos', requireAuth, async (request, response) => {
  if (!payos) {
    return response.status(503).json({
      code: 'PAYOS_NOT_CONFIGURED',
      error: payosConfigurationStarted
        ? 'Cấu hình PayOS chưa đầy đủ trên máy chủ.'
        : 'Thanh toán PayOS chưa được cấu hình trên máy chủ.',
    })
  }
  if (!firestore) {
    return response.status(503).json({
      code: 'PAYOS_STORAGE_UNAVAILABLE',
      error: 'Thanh toán PayOS yêu cầu Firestore được cấu hình để lưu trạng thái đơn hàng.',
    })
  }

  const bookingId = request.params.id
  const bookingReference = firestore.collection('bookings').doc(bookingId)
  const now = new Date().toISOString()
  const reconciliationRequired = () => ({
    status: 409,
    body: {
      code: 'PAYOS_RECONCILIATION_REQUIRED',
      error: 'Không thể khôi phục an toàn payment link PayOS. Vui lòng đối soát đơn hàng trước khi tiếp tục.',
    },
  })
  const parseBookingExpiry = parseIsoExpiry
  const paymentLinkIdsMatch = (...values) => {
    const presentValues = values.filter((value) => value !== undefined && value !== null)
    return presentValues.length > 0
      && presentValues.every((value) => typeof value === 'string' && value.trim())
      && new Set(presentValues).size === 1
  }
  const paymentLinkIdsAreAbsent = (...values) => (
    values.every((value) => value === undefined || value === null)
  )
  let recoveringExistingPayment = false
  let paymentFailureStage = 'prepare_booking_payment'

  try {
    let preparation
    {
      preparation = await firestore.runTransaction(async (transaction) => {
        const document = await transaction.get(bookingReference)
        if (!document.exists) return { status: 404, body: { error: 'Không tìm thấy vé.' } }
        const booking = { id: document.id, ...document.data() }
        if (booking.uid !== request.authUser.uid) {
          return { status: 403, body: { error: 'Bạn không có quyền thanh toán vé này.' } }
        }
        if (booking.status === 'paid') return { status: 200, body: booking, action: 'done' }
        if (booking.paymentMode !== 'PAYOS') {
          return { status: 409, body: { error: 'Đơn hàng này không sử dụng thanh toán PayOS.' } }
        }
        if (['cancelled', 'expired'].includes(booking.status)) {
          return { status: 410, body: { code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' } }
        }
        const bookingExpiryTime = parseBookingExpiry(booking.expiresAt)
        if (!Number.isFinite(bookingExpiryTime)) {
          return {
            status: 409,
            body: {
              code: 'BOOKING_EXPIRY_INVALID',
              error: 'Không thể xác minh thời hạn giữ ghế của đơn hàng. Vui lòng liên hệ hỗ trợ.',
            },
          }
        }
        if (bookingExpiryTime <= Date.now()) {
          return { status: 410, body: { code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' } }
        }
        if (bookingExpiryTime <= Date.now() + payosExpirySafetyMarginMs) {
          return {
            status: 409,
            body: {
              code: 'BOOKING_EXPIRING',
              error: 'Đơn hàng sắp hết hạn. Không thể xác minh payment link an toàn; vui lòng kiểm tra lại trạng thái.',
            },
          }
        }
        if (booking.status !== 'pending') {
          return { status: 409, body: { error: 'Trạng thái đơn hàng không cho phép thanh toán.' } }
        }
        const priceDetails = getBookingPriceDetails(booking)
        if (!priceDetails) {
          return { status: 409, body: { error: 'Thông tin số tiền của đơn hàng không hợp lệ.' } }
        }
        const expectedTotal = priceDetails.total
        let expectedPaymentLinkId = null
        if (booking.payosPayment) {
          const orderCode = booking.payosPayment.orderCode
          if (!Number.isSafeInteger(orderCode) || orderCode <= 0) return reconciliationRequired()
          const orderDocument = await transaction.get(
            firestore.collection('payos_orders').doc(String(orderCode)),
          )
          const order = orderDocument.exists ? orderDocument.data() : null
          const bookingPaymentLinkId = booking.payosPayment.paymentLinkId
          const orderPaymentLinkId = order?.paymentLinkId
          const storedLinkIdsMatch = paymentLinkIdsMatch(
            bookingPaymentLinkId,
            orderPaymentLinkId,
          )
          const storedLinkIdsAreAbsent = paymentLinkIdsAreAbsent(
            bookingPaymentLinkId,
            orderPaymentLinkId,
          )
          if (
            !order
            || typeof order.bookingId !== 'string'
            || order.bookingId !== booking.id
            || typeof booking.uid !== 'string'
            || !booking.uid
            || order.uid !== booking.uid
            || !Number.isSafeInteger(booking.payosPayment.amount)
            || booking.payosPayment.amount <= 0
            || booking.payosPayment.amount !== expectedTotal
            || !Number.isSafeInteger(order.amount)
            || order.amount <= 0
            || order.amount !== expectedTotal
            || (!storedLinkIdsMatch && !storedLinkIdsAreAbsent)
          ) {
            return reconciliationRequired()
          }
          if (hasRecordedPayosTransaction(booking, order)) {
            return reconciliationRequired()
          }
          expectedPaymentLinkId = bookingPaymentLinkId || orderPaymentLinkId || null
        }
        if (booking.payosPayment?.status === 'PENDING') {
          if (!expectedPaymentLinkId) return reconciliationRequired()
          return {
            status: 200,
            body: booking,
            action: 'recover',
            expectedPaymentLinkId,
          }
        }
        if (booking.payosPayment?.status === 'CREATING') {
          const createdAt = Date.parse(booking.payosPayment.createdAt)
          if (Number.isFinite(createdAt) && Date.now() - createdAt < 120000) {
            return { status: 202, body: booking, action: 'busy' }
          }
          return {
            status: 200,
            body: booking,
            action: 'recover',
            expectedPaymentLinkId,
          }
        }
        if (booking.payosPayment?.status === 'FAILED') {
          return {
            status: 200,
            body: booking,
            action: 'recover',
            expectedPaymentLinkId,
          }
        }
        if (booking.payosPayment) {
          return { status: 409, body: { code: 'PAYMENT_ALREADY_STARTED', error: 'Đơn hàng đã có giao dịch PayOS. Hãy kiểm tra trạng thái thay vì tạo link mới.' } }
        }
        if (request.body?.recoverOnly === true) {
          return {
            status: 409,
            body: {
              code: 'PAYMENT_NOT_FOUND',
              error: 'Đơn hàng chưa có payment link PayOS để kiểm tra hoặc khôi phục.',
            },
          }
        }

        const lockReferences = booking.seats.map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(booking.movieId, booking.date, booking.time, seat)))
        const locks = await Promise.all(lockReferences.map((reference) => transaction.get(reference)))
        const invalidLock = locks.findIndex((lock) => (
          !lock.exists
          || lock.data().bookingId !== booking.id
          || !lock.data().expiresAt
          || Date.parse(lock.data().expiresAt) <= Date.now()
        ))
        if (invalidLock >= 0) {
          return {
            status: 409,
            body: { code: 'SEAT_UNAVAILABLE', error: `Ghế ${booking.seats[invalidLock]} không còn được giữ.` },
          }
        }

        let orderCode
        let orderReference
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const candidate = randomInt(100000000, 2147483647)
          const candidateReference = firestore.collection('payos_orders').doc(String(candidate))
          const candidateDocument = await transaction.get(candidateReference)
          if (!candidateDocument.exists) {
            orderCode = candidate
            orderReference = candidateReference
            break
          }
        }
        if (!orderCode) throw new Error('Unable to allocate a unique PayOS order code.')

        const payment = {
          orderCode,
          amount: expectedTotal,
          description: `CP${orderCode.toString(36).toUpperCase()}`,
          status: 'CREATING',
          createdAt: now,
          expiresAt: booking.expiresAt,
        }
        transaction.set(orderReference, {
          bookingId,
          uid: booking.uid,
          amount: expectedTotal,
          status: 'CREATING',
          createdAt: now,
        })
        transaction.update(bookingReference, {
          paymentMode: 'PAYOS',
          paymentStatus: 'creating',
          payosPayment: payment,
          updatedAt: now,
        })
        return {
          status: 200,
          body: { ...booking, paymentMode: 'PAYOS', paymentStatus: 'creating', payosPayment: payment },
          action: 'create',
        }
      })
    }

    if (preparation.action === 'done' || preparation.action === 'busy') {
      return response.status(preparation.status).json(bookingWithoutPayosQr(preparation.body))
    }
    if (preparation.action === 'recover') {
      recoveringExistingPayment = true
      paymentFailureStage = 'recover_existing_payment'
      const booking = preparation.body
      const payment = booking.payosPayment
      const existingPayment = await payos.paymentRequests.get(payment.orderCode)
      if (
        existingPayment?.orderCode !== payment.orderCode
        || !Number.isSafeInteger(existingPayment.amount)
        || existingPayment.amount <= 0
        || existingPayment.amount !== payment.amount
        || typeof existingPayment.id !== 'string'
        || !existingPayment.id.trim()
        || (preparation.expectedPaymentLinkId
          && existingPayment.id !== preparation.expectedPaymentLinkId)
      ) {
        return response.status(409).json(reconciliationRequired().body)
      }

      const checkoutUrl = `https://pay.payos.vn/web/${encodeURIComponent(existingPayment.id)}`
      const paymentIsPending = existingPayment.status === 'PENDING'
      const paymentMetadata = Object.fromEntries(
        Object.entries(payment).filter(([field]) => (
          !['qrCode', 'qrCodeType', 'checkoutUrl', 'bin', 'accountNumber', 'accountName'].includes(field)
        )),
      )
      const recoveredPayment = {
        ...paymentMetadata,
        status: existingPayment.status,
        paymentLinkId: existingPayment.id,
        qrCode: paymentIsPending
          ? payment.qrCode || checkoutUrl
          : null,
        qrCodeType: paymentIsPending
          ? payment.qrCode ? payment.qrCodeType || null : 'checkout_url'
          : null,
        ...(paymentIsPending
          ? {
            checkoutUrl,
            ...(payment.bin ? { bin: payment.bin } : {}),
            ...(payment.accountNumber ? { accountNumber: payment.accountNumber } : {}),
            ...(payment.accountName ? { accountName: payment.accountName } : {}),
          }
          : {}),
      }
      const recoveredBooking = await firestore.runTransaction(async (transaction) => {
        const [currentDocument, orderDocument] = await Promise.all([
          transaction.get(bookingReference),
          transaction.get(firestore.collection('payos_orders').doc(String(payment.orderCode))),
        ])
        if (!currentDocument.exists || !orderDocument.exists) {
          return { reconciliationRequired: true }
        }
        const currentBooking = { id: currentDocument.id, ...currentDocument.data() }
        if (currentBooking.payosPayment?.orderCode !== payment.orderCode) {
          return { reconciliationRequired: true }
        }
        const currentOrder = orderDocument.data()
        if (
          typeof currentOrder.bookingId !== 'string'
          || currentOrder.bookingId !== currentBooking.id
          || typeof currentBooking.uid !== 'string'
          || !currentBooking.uid
          || currentOrder.uid !== currentBooking.uid
        ) {
          return { reconciliationRequired: true }
        }
        const currentPriceDetails = getBookingPriceDetails(currentBooking)
        if (
          !currentPriceDetails
          || currentPriceDetails.total !== existingPayment.amount
          || !Number.isSafeInteger(currentBooking.payosPayment?.amount)
          || currentBooking.payosPayment.amount !== existingPayment.amount
          || !Number.isSafeInteger(currentOrder.amount)
          || currentOrder.amount !== existingPayment.amount
          || !paymentLinkIdsMatch(
            currentBooking.payosPayment?.paymentLinkId,
            currentOrder.paymentLinkId,
            existingPayment.id,
            preparation.expectedPaymentLinkId,
          )
        ) {
          return { reconciliationRequired: true }
        }
        if (currentBooking.status === 'paid' && currentBooking.paymentStatus === 'paid') {
          return { alreadyPaid: true, booking: currentBooking }
        }
        if (hasRecordedPayosTransaction(currentBooking, currentOrder)) {
          return { reconciliationRequired: true }
        }
        const currentExpiryTime = parseBookingExpiry(currentBooking.expiresAt)
        if (!Number.isFinite(currentExpiryTime)) {
          return { reconciliationRequired: true }
        }
        const recoveryCheckTime = Date.now()
        const expired = currentBooking.status === 'pending' && currentExpiryTime <= recoveryCheckTime
        if (
          currentBooking.status === 'pending'
          && !expired
          && currentExpiryTime <= recoveryCheckTime + payosExpirySafetyMarginMs
        ) {
          return { expirySafetyWindow: true }
        }
        const webhookProcessed = Boolean(currentBooking.payosPayment?.transactionReference)
        const preserveOrderStatus = webhookProcessed
          || currentBooking.status === 'paid'
          || currentBooking.paymentStatus === 'paid'
          || currentOrder.status === 'PAID'
        const preservePaymentState = webhookProcessed
          || (currentBooking.status === 'paid' && currentBooking.paymentStatus === 'paid')
          || currentBooking.status !== 'pending'
          || ['refund_required', 'amount_mismatch'].includes(currentBooking.paymentStatus)
        const paidRecoveryWriteState = existingPayment.status === 'PAID'
          ? getPayosPaidRecoveryWriteState(currentBooking, currentOrder, existingPayment.id)
          : null
        const expiredLockReferences = expired
          ? currentBooking.seats.map((seat) => firestore.collection('seat_locks')
            .doc(seatKey(currentBooking.movieId, currentBooking.date, currentBooking.time, seat)))
          : []
        const expiredLocks = await Promise.all(expiredLockReferences.map((reference) => transaction.get(reference)))
        const currentPaymentStatus = paidRecoveryWriteState
          ? paidRecoveryWriteState.paymentStatus
          : preservePaymentState
            ? currentBooking.paymentStatus
            : ['cancelled', 'expired'].includes(currentBooking.status)
              ? currentBooking.paymentStatus
              : expired ? 'expired'
              : existingPayment.status === 'PENDING'
                ? 'pending'
                : String(existingPayment.status).toLowerCase()
        const paymentForStorage = paidRecoveryWriteState
          ? paidRecoveryWriteState.payosPayment
          : preservePaymentState
            ? { ...recoveredPayment, ...currentBooking.payosPayment }
            : recoveredPayment
        const updatedAt = new Date().toISOString()
        transaction.update(bookingReference, {
          ...(expired ? { status: 'expired' } : {}),
          payosPayment: paymentForStorage,
          paymentStatus: currentPaymentStatus,
          updatedAt,
        })
        expiredLocks.forEach((lock, index) => {
          if (lock.exists && lock.data().bookingId === currentBooking.id) transaction.delete(expiredLockReferences[index])
        })
        transaction.update(firestore.collection('payos_orders').doc(String(payment.orderCode)), {
          status: paidRecoveryWriteState
            ? paidRecoveryWriteState.orderStatus
            : preserveOrderStatus ? currentOrder.status : existingPayment.status,
          paymentLinkId: existingPayment.id,
          updatedAt,
        })
        return {
          ...currentBooking,
          payosPayment: paidRecoveryWriteState ? recoveredPayment : paymentForStorage,
          paymentStatus: currentPaymentStatus,
          updatedAt,
        }
      })
      if (recoveredBooking?.reconciliationRequired) {
        return response.status(409).json(reconciliationRequired().body)
      }
      if (recoveredBooking?.alreadyPaid) {
        return response.json(bookingWithoutPayosQr(recoveredBooking.booking))
      }
      if (recoveredBooking?.expirySafetyWindow) {
        return response.status(409).json({
          code: 'BOOKING_EXPIRING',
          error: 'Đơn hàng sắp hết hạn. Không thể xác minh payment link an toàn; vui lòng kiểm tra lại trạng thái.',
        })
      }
      if (
        !recoveredBooking
        || ['cancelled', 'expired'].includes(recoveredBooking.status)
        || (recoveredBooking.status !== 'pending' && recoveredBooking.status !== 'paid')
        || ['refund_required', 'amount_mismatch'].includes(recoveredBooking.paymentStatus)
        || (recoveredBooking.status !== 'paid' && bookingExpired(recoveredBooking))
      ) {
        await cancelPayosPaymentLink(recoveredBooking || booking, 'Booking is no longer active')
        return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' })
      }
      const currentExpiryTime = parseBookingExpiry(recoveredBooking.expiresAt)
      if (
        recoveredBooking.status === 'pending'
        && Number.isFinite(currentExpiryTime)
        && currentExpiryTime <= Date.now() + payosExpirySafetyMarginMs
      ) {
        if (currentExpiryTime <= Date.now()) {
          await expireBookingIfDue(bookingId)
          await cancelPayosPaymentLink(recoveredBooking, 'Booking is no longer active', {
            allowExpiringPending: true,
          })
          return response.status(410).json({
            code: 'BOOKING_EXPIRED',
            error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.',
          })
        }
        await cancelPayosPaymentLink(recoveredBooking, 'Booking is expiring', {
          allowExpiringPending: true,
        })
        return response.status(409).json({
          code: 'BOOKING_EXPIRING',
          error: 'Đơn hàng sắp hết hạn. Payment link đã được kiểm tra nhưng QR không được trả về.',
        })
      }
      return response.json(recoveredBooking)
    }
    if (preparation.status !== 200 || preparation.action !== 'create') {
      return response.status(preparation.status).json(preparation.body)
    }

    const booking = preparation.body
    const payment = booking.payosPayment
    paymentFailureStage = 'create_payment_link'
    const createdPayment = await payos.paymentRequests.create({
      orderCode: payment.orderCode,
      amount: payment.amount,
      description: payment.description,
      buyerEmail: booking.email || undefined,
      items: [{
        name: `Ve xem phim ${booking.movieTitle}`.slice(0, 100),
        quantity: booking.seats.length,
        price: getBookingPriceDetails(booking)?.seatPrice,
      }],
      returnUrl: paymentReturnUrl(bookingId, 'returned'),
      cancelUrl: paymentReturnUrl(bookingId, 'cancelled'),
      expiredAt: Math.floor(Date.parse(booking.expiresAt) / 1000),
    })
    paymentFailureStage = 'process_create_payment_response'
    const completedPayment = buildPayosCreatePaymentRecord(payment, createdPayment)
    if (completedPayment.responseValidation) {
      console.error('PayOS create response failed validation:', {
        bookingId,
        orderCode: payment.orderCode,
        expectedAmount: payment.amount,
        ...completedPayment.responseValidation,
      })
    }

    let completedBooking
    {
      const orderReference = firestore.collection('payos_orders').doc(String(payment.orderCode))
      completedBooking = await firestore.runTransaction(async (transaction) => {
        const [currentDocument, orderDocument] = await Promise.all([
          transaction.get(bookingReference),
          transaction.get(orderReference),
        ])
        if (!currentDocument.exists || !orderDocument.exists) return null
        const currentBooking = { id: currentDocument.id, ...currentDocument.data() }
        if (currentBooking.payosPayment?.orderCode !== payment.orderCode) return null
        const updatedAt = new Date().toISOString()
        const webhookProcessed = Boolean(currentBooking.payosPayment?.transactionReference)
        const alreadyPaid = currentBooking.status === 'paid'
          && currentBooking.paymentMode === 'PAYOS'
          && currentBooking.paymentStatus === 'paid'
        const orderAlreadyPaid = orderDocument.data().status === 'PAID'
        const expired = currentBooking.status === 'pending' && bookingExpired(currentBooking)
        const expiredLockReferences = expired
          ? currentBooking.seats.map((seat) => firestore.collection('seat_locks')
            .doc(seatKey(currentBooking.movieId, currentBooking.date, currentBooking.time, seat)))
          : []
        const expiredLocks = await Promise.all(expiredLockReferences.map((reference) => transaction.get(reference)))
        const preservePaymentState = webhookProcessed
          || alreadyPaid
          || currentBooking.status !== 'pending'
          || ['refund_required', 'amount_mismatch'].includes(currentBooking.paymentStatus)
        const currentPaymentStatus = preservePaymentState || ['cancelled', 'expired'].includes(currentBooking.status)
          ? currentBooking.paymentStatus
          : expired ? 'expired'
          : ['PAID', 'PENDING'].includes(completedPayment.status)
            ? 'pending'
            : ['CANCELLED', 'EXPIRED', 'FAILED'].includes(completedPayment.status)
              ? completedPayment.status.toLowerCase()
              : currentBooking.paymentStatus
        const paymentForStorage = preservePaymentState
          ? { ...completedPayment, ...currentBooking.payosPayment }
          : completedPayment
        transaction.update(bookingReference, {
          ...(expired ? { status: 'expired' } : {}),
          payosPayment: paymentForStorage,
          paymentStatus: currentPaymentStatus,
          updatedAt,
        })
        expiredLocks.forEach((lock, index) => {
          if (lock.exists && lock.data().bookingId === currentBooking.id) transaction.delete(expiredLockReferences[index])
        })
        transaction.update(orderReference, {
          status: webhookProcessed || orderAlreadyPaid
            ? orderDocument.data().status
            : alreadyPaid ? 'PAID'
              : completedPayment.status === 'CREATING'
                ? orderDocument.data().status
                : completedPayment.status,
          ...(completedPayment.paymentLinkId
            ? { paymentLinkId: completedPayment.paymentLinkId }
            : {}),
          ...(completedPayment.responseValidation
            ? { paymentResponseValidation: completedPayment.responseValidation }
            : {}),
        })
        return { ...currentBooking, payosPayment: paymentForStorage, paymentStatus: currentPaymentStatus, updatedAt }
      })
    }

    if (
      !completedBooking
      || ['cancelled', 'expired'].includes(completedBooking.status)
      || (completedBooking.status !== 'pending' && completedBooking.status !== 'paid')
      || ['refund_required', 'amount_mismatch'].includes(completedBooking.paymentStatus)
      || (completedBooking.status !== 'paid' && bookingExpired(completedBooking))
    ) {
      await cancelPayosPaymentLink(completedBooking || booking, 'Booking is no longer active')
      return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' })
    }
    if (completedBooking.status === 'paid') {
      return response.json(bookingWithoutPayosQr(completedBooking))
    }
    const completedExpiryTime = parseIsoExpiry(completedBooking.expiresAt)
    if (
      completedBooking.status === 'pending'
      && Number.isFinite(completedExpiryTime)
      && completedExpiryTime <= Date.now() + payosExpirySafetyMarginMs
    ) {
      if (completedExpiryTime <= Date.now()) {
        await expireBookingIfDue(bookingId)
        await cancelPayosPaymentLink(completedBooking, 'Booking is no longer active', {
          allowExpiringPending: true,
        })
        return response.status(410).json({
          code: 'BOOKING_EXPIRED',
          error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.',
        })
      }
      await cancelPayosPaymentLink(completedBooking, 'Booking is expiring', {
        allowExpiringPending: true,
      })
      return response.status(409).json({
        code: 'BOOKING_EXPIRING',
        error: 'Đơn hàng sắp hết hạn. Payment link đã được kiểm tra nhưng QR không được trả về.',
      })
    }
    return response.json(completedBooking)
  } catch (error) {
    console.error('PayOS payment link flow failed:', {
      bookingId,
      stage: paymentFailureStage,
      ...getPayosFailureLogDetails(error),
    })
    if (recoveringExistingPayment) {
      return response.status(502).json({
        code: 'PAYOS_RECOVERY_FAILED',
        error: 'Không thể truy vấn hoặc khôi phục payment link hiện có. Không tạo link mới; vui lòng đối soát đơn hàng.',
      })
    }
    try {
      {
        await firestore.runTransaction(async (transaction) => {
          const document = await transaction.get(bookingReference)
          if (!document.exists) return
          const booking = document.data()
          if (booking.payosPayment?.status !== 'CREATING') return
          const orderReference = firestore.collection('payos_orders').doc(String(booking.payosPayment.orderCode))
          const orderDocument = await transaction.get(orderReference)
          transaction.update(bookingReference, {
            paymentStatus: 'payment_creation_failed',
            payosPayment: { ...booking.payosPayment, status: 'FAILED' },
            updatedAt: new Date().toISOString(),
          })
          if (orderDocument.exists) transaction.update(orderReference, { status: 'FAILED' })
        })
      }
    } catch (stateError) {
      console.error('PayOS failure state persistence failed:', {
        bookingId,
        stage: 'persist_failure_state',
        ...getPayosFailureLogDetails(stateError),
      })
    }
    return response.status(502).json({
      code: 'PAYOS_CREATE_FAILED',
      error: 'Không thể tạo mã thanh toán PayOS. Đơn hàng vẫn đang giữ ghế đến thời hạn.',
    })
  }
})

app.post('/api/bookings/:id/payment/demo', requireAuth, async (request, response) => {
  if (!demoPaymentsEnabled) {
    return response.status(503).json({
      code: 'DEMO_PAYMENTS_DISABLED',
      error: 'Thanh toán DEMO chỉ được bật rõ ràng trong môi trường development hoặc test.',
    })
  }
  const { outcome, method } = request.body || {}
  if (!['success', 'failure'].includes(outcome) || !demoPaymentMethods.has(method)) {
    return response.status(400).json({ error: 'Phương thức hoặc kết quả thanh toán DEMO không hợp lệ.' })
  }
  try {
    let booking
    if (firestore) {
      const reference = firestore.collection('bookings').doc(request.params.id)
      const document = await reference.get()
      if (document.exists) booking = { id: document.id, ...document.data(), reference }
    } else {
      booking = inMemoryBookings.get(request.params.id)
    }
    if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    if (booking.uid !== request.authUser.uid) return response.status(403).json({ error: 'Bạn không có quyền thanh toán vé này.' })
    if (booking.paymentMode !== 'DEMO') return response.status(409).json({ error: 'Đơn hàng này không sử dụng thanh toán DEMO.' })
    if (booking.status === 'paid') {
      const paidBooking = Object.fromEntries(Object.entries(booking).filter(([key]) => key !== 'reference'))
      return response.json(paidBooking)
    }
    if (firestore) {
      const transactionResult = await firestore.runTransaction(async (transaction) => {
        const currentDocument = await transaction.get(booking.reference)
        if (!currentDocument.exists) return { status: 404, body: { error: 'Không tìm thấy vé.' } }
        const currentBooking = { id: currentDocument.id, ...currentDocument.data() }
        if (currentBooking.uid !== request.authUser.uid) {
          return { status: 403, body: { error: 'Bạn không có quyền thanh toán vé này.' } }
        }
        if (currentBooking.paymentMode !== 'DEMO') {
          return { status: 409, body: { error: 'Đơn hàng này không sử dụng thanh toán DEMO.' } }
        }
        if (currentBooking.status === 'paid') return { status: 200, body: currentBooking }
        if (['cancelled', 'expired'].includes(currentBooking.status)) {
          return { status: 410, body: { code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy. Vui lòng chọn lại ghế.' } }
        }

        const lockRefs = currentBooking.seats.map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(currentBooking.movieId, currentBooking.date, currentBooking.time, seat)))
        const locks = await Promise.all(lockRefs.map((reference) => transaction.get(reference)))
        const unavailableLock = locks.findIndex((lock) => !lock.exists || lock.data().bookingId !== currentBooking.id)
        if (unavailableLock >= 0) {
          return {
            status: 409,
            body: { code: 'SEAT_UNAVAILABLE', error: `Ghế ${currentBooking.seats[unavailableLock]} không còn được giữ. Vui lòng chọn lại ghế.` },
          }
        }

        const isExpired = bookingExpired(currentBooking)
        const updatedAt = new Date().toISOString()
        if (isExpired) {
          transaction.update(booking.reference, { status: 'expired', paymentStatus: 'expired', updatedAt })
          lockRefs.forEach((reference) => transaction.delete(reference))
          return { status: 410, body: { code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn. Vui lòng chọn lại ghế.' } }
        }

        const updated = {
          status: outcome === 'success' ? 'paid' : 'payment_failed',
          paymentStatus: outcome === 'success' ? 'demo_success' : 'demo_failed',
          paymentMode: 'DEMO',
          paymentMethod: method,
          updatedAt,
        }
        transaction.update(booking.reference, updated)
        if (outcome === 'success') lockRefs.forEach((reference) => transaction.update(reference, { expiresAt: null }))
        return { status: 200, body: { ...currentBooking, ...updated } }
      })
      return response.status(transactionResult.status).json(transactionResult.body)
    }
    if (['cancelled', 'expired'].includes(booking.status)) {
      return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy. Vui lòng chọn lại ghế.' })
    }
    if (bookingExpired(booking)) {
      const updated = { status: 'expired', paymentStatus: 'expired', updatedAt: new Date().toISOString() }
      const expiredBooking = { ...booking, ...updated }
      inMemoryBookings.set(booking.id, expiredBooking)
      return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn. Vui lòng chọn lại ghế.' })
    }
    const updated = {
      status: outcome === 'success' ? 'paid' : 'payment_failed',
      paymentStatus: outcome === 'success' ? 'demo_success' : 'demo_failed',
      paymentMode: 'DEMO',
      paymentMethod: method,
      updatedAt: new Date().toISOString(),
    }
    const finalBooking = { ...booking, ...updated }
    inMemoryBookings.set(booking.id, finalBooking)
    return response.json(finalBooking)
  } catch (error) {
    console.error('Không thể xử lý thanh toán demo:', error.code || error.message)
    return response.status(500).json({ error: 'Không thể xử lý thanh toán mô phỏng.' })
  }
})

const canonicalizePayosAuditPayload = (value) => JSON.stringify(
  Object.keys(value || {}).sort().map((key) => [key, value[key]]),
)

const buildPayosWebhookIdentity = (data) => {
  const auditPayload = {
    amount: data.amount,
    code: data.code,
    currency: data.currency,
    description: data.description,
    orderCode: data.orderCode,
    paymentLinkId: data.paymentLinkId,
    reference: data.reference,
    transactionDateTime: data.transactionDateTime,
  }
  const payloadJson = canonicalizePayosAuditPayload(auditPayload)
  const payloadHash = createHash('sha256').update(payloadJson).digest('hex')
  const groupId = createHash('sha256')
    .update(JSON.stringify([data.orderCode, data.paymentLinkId, data.reference]))
    .digest('hex')
  return { auditPayload, payloadJson, payloadHash, groupId }
}

const handlePayosWebhook = async (request, response) => {
  if (!payos) return response.status(503).json({ error: 'PayOS chưa được cấu hình.' })
  try {
    const data = await payos.webhooks.verify(request.body)
    if (!firestore) return response.status(503).json({ error: 'Firestore chưa được cấu hình để nhận thanh toán PayOS.' })

    const {
      auditPayload,
      payloadJson,
      payloadHash,
      groupId,
    } = buildPayosWebhookIdentity(data)
    const orderCode = data.orderCode
    const paymentLinkId = data.paymentLinkId
    const reference = data.reference
    const now = new Date().toISOString()
    const auditHistoryLimit = 20

    const auditGroupReference = firestore.collection('payos_webhook_events').doc(groupId)
    const auditEventReference = auditGroupReference.collection('events').doc(payloadHash)
    const unmatchedGroupReference = firestore.collection('payos_webhook_unmatched').doc(groupId)
    const unmatchedEventReference = unmatchedGroupReference.collection('events').doc(payloadHash)
    const orderReference = firestore.collection('payos_orders').doc(String(orderCode))

    const result = await firestore.runTransaction(async (transaction) => {
      const [
        orderDocument,
        auditGroupDocument,
        auditEventDocument,
        unmatchedGroupDocument,
        unmatchedEventDocument,
      ] = await Promise.all([
        transaction.get(orderReference),
        transaction.get(auditGroupReference),
        transaction.get(auditEventReference),
        transaction.get(unmatchedGroupReference),
        transaction.get(unmatchedEventReference),
      ])

      const groupMatches = (document) => !document.exists || (
        document.data().orderCode === orderCode
        && document.data().paymentLinkId === paymentLinkId
        && document.data().reference === reference
      )
      const eventMatches = (document) => !document.exists || (
        document.data().payloadHash === payloadHash
        && canonicalizePayosAuditPayload(document.data().auditPayload) === payloadJson
      )
      const receiptConflict = !groupMatches(auditGroupDocument)
        || !eventMatches(auditEventDocument)
        || !groupMatches(unmatchedGroupDocument)
        || !eventMatches(unmatchedEventDocument)

      const safeArray = (values) => values.map((value) => (
        value === undefined ? null : value
      ))
      const coreFields = {
        orderCode,
        paymentLinkId,
        reference,
      }

      const upsertReceipt = (groupReference, groupDocument, eventReference, eventDocument, {
        result: receiptResult,
        reason = null,
        bookingId = null,
        details = {},
        unmatched = false,
      }) => {
        const groupIdentityMatches = groupMatches(groupDocument)
        const eventIdentityMatches = eventMatches(eventDocument)
        const collision = !groupIdentityMatches || !eventIdentityMatches
        const receiptReason = collision ? 'payload_or_group_conflict' : reason
        const finalResult = collision ? 'conflict' : receiptResult
        const resultKey = createHash('sha256')
          .update(JSON.stringify([finalResult, receiptReason, details]))
          .digest('hex')
        const newResultEntry = {
          id: resultKey,
          result: finalResult,
          reason: receiptReason,
          at: now,
          details,
        }

        if (!groupDocument.exists) {
          transaction.create(groupReference, {
            ...coreFields,
            firstReceivedAt: now,
          })
        }

        if (!eventDocument.exists) {
          transaction.create(eventReference, {
            ...coreFields,
            eventId: payloadHash,
            payloadHash,
            auditPayload,
            bookingId,
            receivedAt: now,
            lastReceivedAt: now,
            ...(unmatched && request.body && typeof request.body === 'object'
              ? { webhookPayload: request.body }
              : {}),
            deliveryCount: 1,
            latestResult: finalResult,
            latestReason: receiptReason,
            resultHistory: [newResultEntry],
            reasonHistory: receiptReason ? [receiptReason] : [],
            details,
            ...(request.payosReconciliationAdminUid
              ? {
                lastReconciliation: buildPayosReconciliationAttempt({
                  adminUid: request.payosReconciliationAdminUid,
                  attemptedAt: now,
                  outcome: finalResult,
                  reason: receiptReason,
                }),
              }
              : {}),
            ...(collision ? { identityConflict: true } : {}),
          })
          return collision
        }

        const previous = eventDocument.data()
        const updates = {
          deliveryCount: (Number.isSafeInteger(previous.deliveryCount)
            ? previous.deliveryCount
            : 1) + 1,
          lastReceivedAt: now,
          latestResult: finalResult,
          latestReason: receiptReason,
        }
        const resultHistory = Array.isArray(previous.resultHistory)
          ? previous.resultHistory
          : []
        updates.resultHistory = [
          ...resultHistory.filter((entry) => entry.id !== resultKey),
          newResultEntry,
        ].slice(-auditHistoryLimit)
        const reasonHistory = Array.isArray(previous.reasonHistory)
          ? previous.reasonHistory
          : []
        const nextReasonHistory = receiptReason
          ? [...reasonHistory.filter((entry) => entry !== receiptReason), receiptReason]
          : reasonHistory
        updates.reasonHistory = nextReasonHistory.slice(-auditHistoryLimit)
        if (!previous.bookingId && bookingId) updates.bookingId = bookingId
        if (collision) {
          const conflicts = Array.isArray(previous.payloadConflicts)
            ? previous.payloadConflicts
            : []
          if (!conflicts.some((conflict) => canonicalizePayosAuditPayload(conflict.auditPayload) === payloadJson)) {
            updates.payloadConflicts = [...conflicts, {
              payloadHash,
              auditPayload,
              observedAt: now,
            }].slice(-auditHistoryLimit)
          }
          updates.lastConflictAt = now
        }
        if (unmatched && !previous.webhookPayload
          && request.body && typeof request.body === 'object') {
          updates.webhookPayload = request.body
        }
        if (request.payosReconciliationAdminUid) {
          updates.lastReconciliation = buildPayosReconciliationAttempt({
            adminUid: request.payosReconciliationAdminUid,
            attemptedAt: now,
            outcome: finalResult,
            reason: receiptReason,
          })
        }
        if (unmatched && (previous.resolvedAt || previous.resolution)) {
          updates.resolvedAt = null
          updates.resolution = null
        } else if (!unmatched && previous.receivedAt && !previous.resolvedAt) {
          updates.resolvedAt = now
          updates.resolution = finalResult
        }
        transaction.update(eventReference, updates)
        return collision
      }

      const finish = ({
        result: finalResult,
        reason = null,
        bookingId = null,
        unmatched = false,
        expectedAmounts = [],
        recordedAmounts = [],
        stateSnapshot = {},
        bookingUpdate = null,
        orderUpdate = null,
        lockDeletes = [],
        lockUpdates = [],
      }) => {
        if (bookingUpdate) transaction.update(bookingUpdate.reference, bookingUpdate.data)
        if (orderUpdate) transaction.update(orderReference, orderUpdate)
        lockDeletes.forEach((reference) => transaction.delete(reference))
        lockUpdates.forEach((reference) => transaction.update(reference, { expiresAt: null }))

        const details = {
          expectedAmounts: safeArray(expectedAmounts),
          recordedAmounts: safeArray(recordedAmounts),
          stateSnapshot,
        }
        const auditCollision = upsertReceipt(
          auditGroupReference,
          auditGroupDocument,
          auditEventReference,
          auditEventDocument,
          {
            result: finalResult,
            reason,
            bookingId,
            details,
            unmatched,
          },
        )
        const shouldWriteUnmatched = unmatched
          || auditCollision
          || unmatchedEventDocument.exists
        const unmatchedCollision = shouldWriteUnmatched
          ? upsertReceipt(
            unmatchedGroupReference,
            unmatchedGroupDocument,
            unmatchedEventReference,
            unmatchedEventDocument,
            {
              result: auditCollision ? 'conflict' : finalResult,
              reason: auditCollision ? 'payload_or_group_conflict' : reason,
              bookingId,
              details,
              unmatched: unmatched || auditCollision,
            },
          )
          : false

        return {
          result: auditCollision || unmatchedCollision ? 'conflict' : finalResult,
          unmatched: unmatched || auditCollision || unmatchedCollision,
          reason: auditCollision || unmatchedCollision ? 'payload_or_group_conflict' : reason,
        }
      }

      if (receiptConflict) {
        return finish({
          result: 'conflict',
          reason: 'payload_or_group_conflict',
          unmatched: true,
        })
      }

      if (data.code !== '00' || data.currency !== 'VND') {
        if (request.isPayosAdminReconciliation) {
          return finish({
            result: 'unmatched',
            reason: 'non_success_code_or_currency',
            unmatched: true,
          })
        }
        return finish({ result: 'ignored', reason: 'non_success_code_or_currency' })
      }

      if (
        !Number.isSafeInteger(orderCode)
        || orderCode <= 0
        || !Number.isSafeInteger(data.amount)
        || data.amount <= 0
        || typeof paymentLinkId !== 'string'
        || !paymentLinkId.trim()
        || typeof reference !== 'string'
        || !reference.trim()
        || typeof data.transactionDateTime !== 'string'
        || !data.transactionDateTime.trim()
      ) {
        return finish({
          result: 'unmatched',
          reason: 'invalid_verified_payload',
          unmatched: true,
        })
      }

      if (!orderDocument.exists) {
        return finish({
          result: 'unmatched',
          reason: 'unknown_order',
          unmatched: true,
        })
      }

      const order = orderDocument.data()
      if (typeof order.bookingId !== 'string' || !order.bookingId) {
        return finish({
          result: 'unmatched',
          reason: 'booking_mismatch',
          unmatched: true,
          expectedAmounts: [order.amount],
        })
      }

      const bookingReference = firestore.collection('bookings').doc(order.bookingId)
      const bookingDocument = await transaction.get(bookingReference)
      if (!bookingDocument.exists) {
        return finish({
          result: 'unmatched',
          reason: 'missing_booking',
          bookingId: order.bookingId,
          unmatched: true,
          expectedAmounts: [order.amount],
        })
      }

      const booking = { id: bookingDocument.id, ...bookingDocument.data() }
      const expectedAmounts = [order.amount, booking.total, booking.payosPayment?.amount]
      const rawBookingReference = booking.payosPayment?.transactionReference ?? null
      const rawOrderReference = order.transactionReference ?? null
      const recordedAmounts = [
        order.actualAmount ?? null,
        booking.payosPayment?.actualAmount ?? null,
      ]
      const stateSnapshot = {
        bookingStatus: booking.status ?? null,
        bookingPaymentStatus: booking.paymentStatus ?? null,
        paymentRecordStatus: booking.payosPayment?.status ?? null,
        orderStatus: order.status ?? null,
        bookingTransactionReference: rawBookingReference,
        orderTransactionReference: rawOrderReference,
        bookingActualAmount: recordedAmounts[1],
        orderActualAmount: recordedAmounts[0],
      }
      const stateDetails = {
        expectedAmounts,
        recordedAmounts,
        stateSnapshot,
      }
      const unmatched = (reason) => finish({
        result: 'unmatched',
        reason,
        bookingId: booking.id,
        unmatched: true,
        ...stateDetails,
      })

      if (
        booking.uid !== order.uid
        || booking.paymentMode !== 'PAYOS'
        || booking.payosPayment?.orderCode !== orderCode
      ) {
        return unmatched('booking_mismatch')
      }

      const orderPaymentLinkId = typeof order.paymentLinkId === 'string'
        && order.paymentLinkId.trim()
        ? order.paymentLinkId
        : null
      const bookingPaymentLinkId = typeof booking.payosPayment?.paymentLinkId === 'string'
        && booking.payosPayment.paymentLinkId.trim()
        ? booking.payosPayment.paymentLinkId
        : null

      if (
        !orderPaymentLinkId && !bookingPaymentLinkId
        || (orderPaymentLinkId && orderPaymentLinkId !== paymentLinkId)
        || (bookingPaymentLinkId && bookingPaymentLinkId !== paymentLinkId)
        || (orderPaymentLinkId && bookingPaymentLinkId
          && orderPaymentLinkId !== bookingPaymentLinkId)
      ) {
        return unmatched('payment_link_mismatch_or_unrecorded')
      }

      const invalidStoredReference = (value) => (
        value !== null
        && (typeof value !== 'string' || !value.trim())
      )
      if (
        invalidStoredReference(rawBookingReference)
        || invalidStoredReference(rawOrderReference)
      ) {
        return unmatched('invalid_stored_reference')
      }

      const bothReferencesNull =
        rawBookingReference === null && rawOrderReference === null
      const referencesEqualAndPresent =
        rawBookingReference !== null
        && rawOrderReference !== null
        && rawBookingReference === rawOrderReference
      if (!bothReferencesNull && !referencesEqualAndPresent) {
        return unmatched('transaction_reference_mismatch')
      }

      if (expectedAmounts.some((amount) => (
        !Number.isSafeInteger(amount) || amount <= 0
      ))) {
        return unmatched('invalid_expected_amount')
      }
      if (recordedAmounts.some((amount) => (
        amount !== null && (!Number.isSafeInteger(amount) || amount <= 0)
      ))) {
        return unmatched('invalid_recorded_amount')
      }

      const presentRecordedAmounts = recordedAmounts.filter((amount) => amount !== null)
      const recordedAmountsConflict = new Set(presentRecordedAmounts).size > 1
      const amountMismatch = expectedAmounts.some((amount) => amount !== data.amount)
        || recordedAmountsConflict
        || presentRecordedAmounts.some((amount) => amount !== data.amount)
      const unconfirmedGetPaidState = isUnconfirmedGetPaidState({
        booking,
        order,
        bothReferencesNull,
        recordedAmounts,
      })
      const paidSignal = !unconfirmedGetPaidState && (booking.status === 'paid'
        || booking.paymentStatus === 'paid'
        || booking.payosPayment?.status === 'PAID'
        || order.status === 'PAID')
      const orderAlreadyPaid = order.status === 'PAID' && !unconfirmedGetPaidState
      const fullyConsistentDuplicate = isFullyConsistentPayosWebhookDuplicate({
        booking,
        order,
        amount: data.amount,
        paymentLinkId,
        reference,
        transactionDateTime: data.transactionDateTime,
        expectedAmounts,
        recordedAmountsConflict,
        referencesEqualAndPresent,
      })

      if (fullyConsistentDuplicate) {
        return finish({
          result: 'duplicate',
          bookingId: booking.id,
          ...stateDetails,
        })
      }

      if (
        paidSignal
        && referencesEqualAndPresent
        && rawBookingReference !== reference
      ) {
        return unmatched('paid_reference_conflict')
      }

      if (amountMismatch) {
        const reason = referencesEqualAndPresent && rawBookingReference !== reference
          ? 'new_reference_amount_mismatch'
          : referencesEqualAndPresent
            ? 'recorded_reference_amount_mismatch'
            : 'amount_mismatch'
        const safeToUpdateMismatchState =
          !paidSignal
          && bothReferencesNull
          && !request.isPayosAdminReconciliation
          && booking.paymentStatus !== 'refund_required'
          && order.status !== 'REFUND_REQUIRED'

        if (safeToUpdateMismatchState) {
          const expired = bookingExpired(booking)
            || ['cancelled', 'expired'].includes(booking.status)
          const targetPaymentStatus = expired ? 'refund_required' : 'amount_mismatch'
          const targetOrderStatus = expired ? 'REFUND_REQUIRED' : 'AMOUNT_MISMATCH'
          const bookingUpdate = (
            booking.paymentStatus !== targetPaymentStatus
            || (booking.status === 'pending' && expired)
          )
            ? {
              reference: bookingReference,
              data: {
                ...(booking.status === 'pending' && expired ? { status: 'expired' } : {}),
                paymentStatus: targetPaymentStatus,
                updatedAt: now,
              },
            }
            : null
          const orderUpdate = !orderAlreadyPaid
            && order.status !== 'REFUND_REQUIRED'
            && order.status !== targetOrderStatus
            ? { status: targetOrderStatus, updatedAt: now }
            : null

          return finish({
            result: 'unmatched',
            reason,
            bookingId: booking.id,
            unmatched: true,
            ...stateDetails,
            bookingUpdate,
            orderUpdate,
          })
        }

        return unmatched(reason)
      }

      if (paidSignal) return unmatched('paid_state_inconsistent')

      if (referencesEqualAndPresent) {
        return unmatched(rawBookingReference === reference
          ? 'recorded_reference_state_inconsistent'
          : 'new_reference_for_existing_order')
      }

      if (presentRecordedAmounts.length > 0) {
        return unmatched('recorded_amount_without_reference')
      }

      if (booking.paymentStatus === 'refund_required'
        || order.status === 'REFUND_REQUIRED') {
        return unmatched('late_payment')
      }

      const bookingExpiryTime = parseIsoExpiry(booking.expiresAt)
      if (!Number.isFinite(bookingExpiryTime)) {
        return unmatched('invalid_booking_expiry')
      }

      if (!validateSeats(booking.seats)) {
        return unmatched('invalid_booking_seats')
      }

      const lockReferences = booking.seats.map((seat) => (
        firestore.collection('seat_locks')
          .doc(seatKey(booking.movieId, booking.date, booking.time, seat))
      ))
      const locks = await Promise.all(
        lockReferences.map((lockReference) => transaction.get(lockReference)),
      )
      const expiryCheckTime = Date.now()
      const locksValid = locks.length === booking.seats.length
        && locks.every((lock) => {
          if (!lock.exists) return false
          const lockData = lock.data()
          const lockExpiryTime = parseIsoExpiry(lockData.expiresAt)
          return lockData.bookingId === booking.id
            && lockData.uid === booking.uid
            && lockData.movieId === String(booking.movieId)
            && lockData.date === booking.date
            && lockData.time === booking.time
            && Number.isFinite(lockExpiryTime)
            && lockExpiryTime > expiryCheckTime
        })
      const bookingActuallyExpired = bookingExpiryTime <= expiryCheckTime
      const lockExpiryTimes = locks.map((lock) => (
        lock.exists ? parseIsoExpiry(lock.data().expiresAt) : Number.NaN
      ))
      const expiryWithinSafetyMargin = isPayosWebhookInExpirySafetyWindow({
        bookingStatus: booking.status,
        bookingExpiryTime,
        lockExpiryTimes,
        locksValid,
        now: expiryCheckTime,
        safetyMarginMs: payosExpirySafetyMarginMs,
      })
      if (expiryWithinSafetyMargin && locksValid && !request.isPayosAdminReconciliation) {
        const expiryEvidence = {
          bookingExpiresAt: booking.expiresAt ?? null,
          bookingExpiryTime: new Date(bookingExpiryTime).toISOString(),
          checkedAt: new Date(expiryCheckTime).toISOString(),
          safetyMarginMs: payosExpirySafetyMarginMs,
          locksValid,
          locks: locks.map((lock, index) => {
            const lockData = lock.exists ? lock.data() : null
            return {
              seat: booking.seats[index],
              exists: lock.exists,
              ownedByBooking: lockData?.bookingId === booking.id,
              expiresAt: lockData?.expiresAt ?? null,
            }
          }),
        }
        return finish({
          result: 'awaiting_reconciliation',
          reason: 'expiry_safety_margin',
          bookingId: booking.id,
          unmatched: true,
          ...stateDetails,
          stateSnapshot: {
            ...stateSnapshot,
            expiryEvidence,
          },
        })
      }
      const expired = bookingActuallyExpired
        || ['cancelled', 'expired'].includes(booking.status)
      const notPending = booking.status !== 'pending'

      if (expired || notPending || !locksValid) {
        if (request.isPayosAdminReconciliation) {
          return unmatched('reconciliation_evidence_incomplete')
        }
        const bookingUpdate = (
          booking.status !== 'paid'
          && booking.paymentStatus !== 'refund_required'
        )
          ? {
            reference: bookingReference,
            data: {
              ...(booking.status === 'pending' && expired ? { status: 'expired' } : {}),
              paymentStatus: 'refund_required',
              updatedAt: now,
            },
          }
          : null
        const orderUpdate = !orderAlreadyPaid
          && order.status !== 'REFUND_REQUIRED'
          ? { status: 'REFUND_REQUIRED', updatedAt: now }
          : null
        const lockDeletes = lockReferences.filter((lockReference, index) => (
          locks[index].exists && locks[index].data().bookingId === booking.id
        ))

        return finish({
          result: 'unmatched',
          reason: expired || notPending ? 'late_payment' : 'seat_lock_unavailable',
          bookingId: booking.id,
          unmatched: true,
          ...stateDetails,
          bookingUpdate,
          orderUpdate,
          lockDeletes,
        })
      }

      const transactionDateTime = data.transactionDateTime
      return finish({
        result: 'paid',
        bookingId: booking.id,
        ...stateDetails,
        bookingUpdate: {
          reference: bookingReference,
          data: {
            status: 'paid',
            paymentStatus: 'paid',
            paymentMode: 'PAYOS',
            payosPayment: {
              ...booking.payosPayment,
              status: 'PAID',
              actualAmount: data.amount,
              transactionReference: reference,
              transactionDateTime,
              paymentLinkId,
            },
            paidAt: now,
            updatedAt: now,
          },
        },
        orderUpdate: {
          status: 'PAID',
          actualAmount: data.amount,
          transactionReference: reference,
          transactionDateTime,
          paymentLinkId,
          updatedAt: now,
        },
        lockUpdates: lockReferences,
      })
    })

    const webhookResponse = getPayosWebhookResponse(result)
    return response.status(webhookResponse.status).json(webhookResponse.body)
  } catch (error) {
    console.error('PayOS webhook processing failed:', {
      stage: 'webhook_processing',
      ...getPayosFailureLogDetails(error),
    })
    const status = error instanceof WebhookError || error instanceof InvalidSignatureError ? 400 : 500
    return response.status(status).json({
      error: status === 400 ? 'Webhook PayOS không hợp lệ.' : 'Không thể xử lý webhook PayOS lúc này.',
    })
  }
}

app.post('/api/payments/payos/webhook', handlePayosWebhook)

app.get('/api/admin/me', requireAuth, requireAdmin, (_request, response) => {
  response.json({ uid: _request.authUser.uid, admin: true })
})

app.get('/api/admin/showtimes', requireAuth, requireAdmin, (_request, response) => {
  response.json(showtimes)
})

app.put('/api/admin/showtimes', requireAuth, requireAdmin, async (request, response) => {
  const nextShowtimes = request.body?.showtimes
  if (!Array.isArray(nextShowtimes) || nextShowtimes.length === 0 || nextShowtimes.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    return response.status(400).json({ error: 'Danh sách suất chiếu không hợp lệ.' })
  }
  showtimes = [...new Set(nextShowtimes)].sort()
  if (firestore) {
    await firestore.collection('settings').doc('showtimes').set({ showtimes, updatedAt: new Date().toISOString() })
  }
  return response.json(showtimes)
})

app.get('/api/admin/stats', requireAuth, requireAdmin, async (_request, response) => {
  try {
    let bookings = []
    let users = 0
    if (firestore) {
      const snapshot = await firestore.collection('bookings').get()
      bookings = snapshot.docs.map((document) => ({ id: document.id, ...document.data() }))
    } else {
      bookings = [...inMemoryBookings.values()]
    }
    if (adminAuth) {
      const userResult = await adminAuth.listUsers(1000)
      users = userResult.users.length
    }
    response.json({
      movies: publishedMovies().length,
      bookings: bookings.length,
      users,
      paidBookings: bookings.filter((booking) => booking.status === 'paid').length,
      revenue: bookings.filter((booking) => booking.status === 'paid').reduce((sum, booking) => sum + Number(booking.total || 0), 0),
    })
  } catch {
    response.status(500).json({ error: 'Không thể tải thống kê.' })
  }
})

app.get('/api/admin/bookings', requireAuth, requireAdmin, async (_request, response) => {
  let bookings = []
  if (firestore) {
    const snapshot = await firestore.collection('bookings').get()
    bookings = snapshot.docs.map((document) => bookingWithoutPayosQr({
      id: document.id,
      ...document.data(),
    }))
  } else {
    bookings = [...inMemoryBookings.values()].map(bookingWithoutPayosQr)
  }
  bookings.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  response.json(bookings)
})

app.patch('/api/admin/bookings/:id', requireAuth, requireAdmin, async (request, response) => {
  if (!['pending', 'payment_failed', 'cancelled'].includes(request.body?.status)) {
    return response.status(400).json({ error: 'Trạng thái vé không hợp lệ.' })
  }
  if (firestore) {
    const reference = firestore.collection('bookings').doc(request.params.id)
    const result = await firestore.runTransaction(async (transaction) => {
      const document = await transaction.get(reference)
      if (!document.exists) return { status: 404, body: { error: 'Không tìm thấy vé.' } }
      const booking = { id: document.id, ...document.data() }
      if (booking.status === 'paid') return { status: 409, body: { error: 'Không thể sửa trạng thái của vé đã thanh toán.' } }
      if (['cancelled', 'expired'].includes(booking.status) && request.body.status !== 'cancelled') {
        return { status: 409, body: { error: 'Không thể mở lại đơn hàng đã đóng.' } }
      }

      const updatedAt = new Date().toISOString()
      const paymentStatus = request.body.status === 'cancelled'
        ? (bookingExpired(booking) ? 'expired' : 'cancelled')
        : request.body.status === 'payment_failed' ? 'failed' : 'pending'
      const status = paymentStatus === 'expired' ? 'expired' : request.body.status
      let lockReferences = []
      let locks = []
      if (request.body.status === 'cancelled') {
        lockReferences = booking.seats.map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(booking.movieId, booking.date, booking.time, seat)))
        locks = await Promise.all(lockReferences.map((lockReference) => transaction.get(lockReference)))
      }
      transaction.update(reference, { status, paymentStatus, updatedAt })
      locks.forEach((lock, index) => {
        if (lock.exists && lock.data().bookingId === booking.id) transaction.delete(lockReferences[index])
      })
      return { status: 200, body: { ...booking, status, paymentStatus, updatedAt } }
    })
    if (result.status === 200 && ['cancelled', 'expired'].includes(result.body.status)
      && result.body.paymentMode === 'PAYOS') {
      await cancelPayosPaymentLink(result.body, 'Booking closed by administrator')
    }
    return response.status(result.status).json(bookingWithoutPayosQr(result.body))
  }
  const booking = inMemoryBookings.get(request.params.id)
  if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
  if (booking.status === 'paid') return response.status(409).json({ error: 'Không thể sửa trạng thái của vé đã thanh toán.' })
  if (['cancelled', 'expired'].includes(booking.status) && request.body.status !== 'cancelled') {
    return response.status(409).json({ error: 'Không thể mở lại đơn hàng đã đóng.' })
  }
  const paymentStatus = request.body.status === 'cancelled'
    ? (bookingExpired(booking) ? 'expired' : 'cancelled')
    : request.body.status === 'payment_failed' ? 'failed' : 'pending'
  const status = paymentStatus === 'expired' ? 'expired' : request.body.status
  const updated = { ...booking, status, paymentStatus, updatedAt: new Date().toISOString() }
  inMemoryBookings.set(request.params.id, updated)
  if (['cancelled', 'expired'].includes(updated.status) && updated.paymentMode === 'PAYOS') {
    await cancelPayosPaymentLink(updated, 'Booking closed by administrator')
  }
  return response.json(bookingWithoutPayosQr(updated))
})

app.get('/api/admin/users', requireAuth, requireAdmin, async (_request, response) => {
  if (!adminAuth) return response.status(503).json({ error: 'Firebase Admin chưa được cấu hình.' })
  try {
    const users = await adminAuth.listUsers(100)
    response.json(users.users.map((user) => ({
      uid: user.uid,
      email: user.email || null,
      displayName: user.displayName || null,
      disabled: user.disabled,
      admin: user.customClaims?.admin === true || getAdminUids().has(user.uid),
      createdAt: user.metadata.creationTime,
    })))
  } catch {
    response.status(500).json({ error: 'Không thể tải danh sách người dùng.' })
  }
})

app.get('/api/admin/movies', requireAuth, requireAdmin, (_request, response) => {
  response.json(movies)
})

app.post('/api/admin/movies', requireAuth, requireAdmin, async (request, response) => {
  const movie = request.body
  if (!movie?.title || typeof movie.title !== 'string') return response.status(400).json({ error: 'Tên phim là bắt buộc.' })
  const id = String(movie.id || movie.title).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `movie-${Date.now()}`
  if (movies.some((item) => item.id === id)) return response.status(409).json({ error: 'Mã phim đã tồn tại.' })
  const created = { ...movie, id, isPublished: movie.isPublished !== false, genres: Array.isArray(movie.genres) ? movie.genres : [], cast: Array.isArray(movie.cast) ? movie.cast : [], director: Array.isArray(movie.director) ? movie.director : [] }
  movies = [...movies, created]
  if (firestore) await firestore.collection('movies').doc(id).set(created)
  return response.status(201).json(created)
})

app.patch('/api/admin/movies/:id', requireAuth, requireAdmin, async (request, response) => {
  const index = movies.findIndex((item) => item.id === request.params.id)
  if (index < 0) return response.status(404).json({ error: 'Không tìm thấy phim.' })
  const updated = { ...movies[index], ...request.body, id: movies[index].id }
  movies[index] = updated
  if (firestore) await firestore.collection('movies').doc(updated.id).set(updated)
  return response.json(updated)
})

app.delete('/api/admin/movies/:id', requireAuth, requireAdmin, async (request, response) => {
  const index = movies.findIndex((item) => item.id === request.params.id)
  if (index < 0) return response.status(404).json({ error: 'Không tìm thấy phim.' })
  const updated = { ...movies[index], isPublished: false }
  movies[index] = updated
  if (firestore) await firestore.collection('movies').doc(request.params.id).set(updated)
  return response.json({ hidden: true, id: request.params.id })
})

app.use((error, _request, response, _next) => {
  if (error instanceof SyntaxError) return response.status(400).json({ error: 'Dữ liệu JSON không hợp lệ.' })
  console.error('Lỗi máy chủ:', error.code || error.message)
  return response.status(500).json({ error: 'Đã xảy ra lỗi máy chủ.' })
})

const startServer = async () => {
  if (firestore) {
    try {
      const persistedMovies = await firestore.collection('movies').get()
      if (!persistedMovies.empty) {
        const overrides = new Map(persistedMovies.docs.map((document) => [document.id, { id: document.id, ...document.data() }]))
        movies = movies.map((movie) => {
          const override = overrides.get(movie.id)
          if (!override) return movie
          return {
            ...movie,
            ...override,
            isPublished: override.isPublished === false ? false : (movie.isPublished !== false),
          }
        })
        overrides.forEach((movie, id) => {
          if (!movies.some((item) => item.id === id)) movies.push(movie)
        })
      }
      const showtimeSettings = await firestore.collection('settings').doc('showtimes').get()
      if (showtimeSettings.exists && Array.isArray(showtimeSettings.data().showtimes)) {
        showtimes = showtimeSettings.data().showtimes
      }
    } catch (error) {
      console.error('Không thể tải dữ liệu phim đã lưu:', error.code || error.message)
    }
  }
  app.listen(port, () => {
    console.log(`CINEPULSE API đang chạy tại http://localhost:${port}`)
  })
}

startServer()

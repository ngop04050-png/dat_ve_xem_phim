import express from 'express'
import cors from 'cors'
import { randomInt } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { InvalidSignatureError, PayOS, WebhookError } from '@payos/node'
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'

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
const seatPrice = 95000
const bookingLifetimeMs = 15 * 60 * 1000
const demoPaymentMethods = new Set(['bank_transfer_demo', 'wallet_demo', 'card_demo'])
const payosCredentials = {
  clientId: process.env.PAYOS_CLIENT_ID?.trim(),
  apiKey: process.env.PAYOS_API_KEY?.trim(),
  checksumKey: process.env.PAYOS_CHECKSUM_KEY?.trim(),
}
const payosConfigured = Object.values(payosCredentials).every(Boolean)
const payosConfigurationStarted = Object.values(payosCredentials).some(Boolean)
const paymentModeForNewBookings = payosConfigured ? 'PAYOS' : 'DEMO'
const payos = payosConfigured ? new PayOS(payosCredentials) : null
const frontendUrl = process.env.FRONTEND_URL || 'https://dat-ve-xem-phim-one.vercel.app'
const inMemoryBookings = new Map()
const inMemoryPayOSOrders = new Map()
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
const bookingExpired = (booking) => Boolean(booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now())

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
    return response.json(bookings)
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
    return response.json(booking)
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
      if (result.status === 200 && ['cancelled', 'expired'].includes(result.body.status)
        && result.body.paymentMode === 'PAYOS'
        && ['PENDING', 'CREATING', 'FAILED'].includes(result.body.payosPayment?.status) && payos) {
        try {
          await payos.paymentRequests.cancel(result.body.payosPayment.orderCode, 'Booking cancelled by customer')
        } catch (error) {
          console.error('Không thể hủy link PayOS sau khi hủy vé:', error.code || error.message)
        }
      }
      return response.status(result.status).json(result.body)
    }

    const booking = inMemoryBookings.get(request.params.id)
    if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    if (booking.uid !== request.authUser.uid) return response.status(403).json({ error: 'Bạn không có quyền hủy vé này.' })
    if (booking.status === 'paid') return response.status(409).json({ error: 'Vé đã thanh toán, không thể hủy tại bước này.' })
    if (['cancelled', 'expired'].includes(booking.status)) return response.json(booking)
    const expired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
    const updated = {
      ...booking,
      status: expired ? 'expired' : 'cancelled',
      paymentStatus: expired ? 'expired' : 'cancelled',
      updatedAt: new Date().toISOString(),
    }
    inMemoryBookings.set(booking.id, updated)
    if (['cancelled', 'expired'].includes(updated.status) && updated.paymentMode === 'PAYOS'
      && ['PENDING', 'CREATING', 'FAILED'].includes(updated.payosPayment?.status) && payos) {
      try {
        await payos.paymentRequests.cancel(updated.payosPayment.orderCode, 'Booking cancelled by customer')
      } catch (error) {
        console.error('Không thể hủy link PayOS sau khi hủy vé:', error.code || error.message)
      }
    }
    return response.json(updated)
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
  return response.status(result.status).json(result.body)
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
  const bookingReference = firestore?.collection('bookings').doc(bookingId)
  const now = new Date().toISOString()

  try {
    let preparation
    if (firestore) {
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
        if (['cancelled', 'expired'].includes(booking.status) || bookingExpired(booking)) {
          return { status: 410, body: { code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' } }
        }
        if (booking.status !== 'pending') {
          return { status: 409, body: { error: 'Trạng thái đơn hàng không cho phép thanh toán.' } }
        }
        const expectedTotal = Array.isArray(booking.seats) ? booking.seats.length * seatPrice : 0
        if (!expectedTotal || booking.total !== expectedTotal || booking.seatPrice !== seatPrice) {
          return { status: 409, body: { error: 'Thông tin số tiền của đơn hàng không hợp lệ.' } }
        }
        if (booking.payosPayment?.status === 'PENDING' && booking.payosPayment.qrCode) {
          return { status: 200, body: booking, action: 'done' }
        }
        if (booking.payosPayment?.status === 'CREATING') {
          const createdAt = Date.parse(booking.payosPayment.createdAt)
          if (Number.isFinite(createdAt) && Date.now() - createdAt < 120000) {
            return { status: 202, body: booking, action: 'busy' }
          }
          return { status: 200, body: booking, action: 'recover' }
        }
        if (booking.payosPayment?.status === 'FAILED') {
          return { status: 200, body: booking, action: 'recover' }
        }
        if (booking.payosPayment) {
          return { status: 409, body: { code: 'PAYMENT_ALREADY_STARTED', error: 'Đơn hàng đã có giao dịch PayOS. Hãy kiểm tra trạng thái thay vì tạo link mới.' } }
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
    } else {
      const booking = inMemoryBookings.get(bookingId)
      if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
      if (booking.uid !== request.authUser.uid) return response.status(403).json({ error: 'Bạn không có quyền thanh toán vé này.' })
      if (booking.status === 'paid') return response.json(booking)
      if (booking.paymentMode !== 'PAYOS') return response.status(409).json({ error: 'Đơn hàng này không sử dụng thanh toán PayOS.' })
      if (['cancelled', 'expired'].includes(booking.status) || bookingExpired(booking)) {
        return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' })
      }
      if (booking.status !== 'pending') return response.status(409).json({ error: 'Trạng thái đơn hàng không cho phép thanh toán.' })
      const expectedTotal = booking.seats.length * seatPrice
      if (booking.total !== expectedTotal || booking.seatPrice !== seatPrice) {
        return response.status(409).json({ error: 'Thông tin số tiền của đơn hàng không hợp lệ.' })
      }
      if (booking.payosPayment?.status === 'PENDING' && booking.payosPayment.qrCode) return response.json(booking)
      if (booking.payosPayment?.status === 'CREATING') {
        const createdAt = Date.parse(booking.payosPayment.createdAt)
        if (Number.isFinite(createdAt) && Date.now() - createdAt < 120000) {
          return response.status(202).json(booking)
        }
        preparation = { status: 200, body: booking, action: 'recover' }
      } else if (booking.payosPayment?.status === 'FAILED') {
        preparation = { status: 200, body: booking, action: 'recover' }
      }
      if (!preparation) {
        if (booking.payosPayment) {
          return response.status(409).json({ code: 'PAYMENT_ALREADY_STARTED', error: 'Đơn hàng đã có giao dịch PayOS. Hãy kiểm tra trạng thái thay vì tạo link mới.' })
        }
        const orderCode = randomInt(100000000, 2147483647)
        if (inMemoryPayOSOrders.has(orderCode)) return response.status(503).json({ error: 'Không thể tạo mã đơn hàng PayOS.' })
        const payment = {
          orderCode,
          amount: expectedTotal,
          description: `CP${orderCode.toString(36).toUpperCase()}`,
          status: 'CREATING',
          createdAt: now,
          expiresAt: booking.expiresAt,
        }
        inMemoryPayOSOrders.set(orderCode, { bookingId, uid: booking.uid, amount: expectedTotal, status: 'CREATING' })
        const updatedBooking = { ...booking, paymentMode: 'PAYOS', paymentStatus: 'creating', payosPayment: payment, updatedAt: now }
        inMemoryBookings.set(bookingId, updatedBooking)
        preparation = { status: 200, body: updatedBooking, action: 'create' }
      }
    }

    if (preparation.action === 'done' || preparation.action === 'busy') {
      return response.status(preparation.status).json(preparation.body)
    }
    if (preparation.action === 'recover') {
      const booking = preparation.body
      const payment = booking.payosPayment
      const existingPayment = await payos.paymentRequests.get(payment.orderCode)
      if (existingPayment.orderCode !== payment.orderCode || existingPayment.amount !== payment.amount) {
        throw new Error('Existing PayOS payment does not match the reserved order.')
      }

      const checkoutUrl = `https://pay.payos.vn/web/${encodeURIComponent(existingPayment.id)}`
      const recoveredPayment = {
        ...payment,
        status: existingPayment.status,
        paymentLinkId: existingPayment.id,
        checkoutUrl,
        qrCode: existingPayment.status === 'PENDING' ? checkoutUrl : null,
        qrCodeType: existingPayment.status === 'PENDING' ? 'checkout_url' : undefined,
      }
      const recoveredBooking = await firestore.runTransaction(async (transaction) => {
        const [currentDocument, orderDocument] = await Promise.all([
          transaction.get(bookingReference),
          transaction.get(firestore.collection('payos_orders').doc(String(payment.orderCode))),
        ])
        if (!currentDocument.exists || !orderDocument.exists) return null
        const currentBooking = { id: currentDocument.id, ...currentDocument.data() }
        if (currentBooking.payosPayment?.orderCode !== payment.orderCode) return null
        const webhookProcessed = Boolean(currentBooking.payosPayment?.transactionReference)
        const preservePaymentState = webhookProcessed
          || (currentBooking.status === 'paid' && currentBooking.paymentStatus === 'paid')
          || currentBooking.status !== 'pending'
          || ['refund_required', 'amount_mismatch'].includes(currentBooking.paymentStatus)
        const expired = currentBooking.status === 'pending' && bookingExpired(currentBooking)
        const expiredLockReferences = expired
          ? currentBooking.seats.map((seat) => firestore.collection('seat_locks')
            .doc(seatKey(currentBooking.movieId, currentBooking.date, currentBooking.time, seat)))
          : []
        const expiredLocks = await Promise.all(expiredLockReferences.map((reference) => transaction.get(reference)))
        const currentPaymentStatus = preservePaymentState
          ? currentBooking.paymentStatus
          : ['cancelled', 'expired'].includes(currentBooking.status)
            ? currentBooking.paymentStatus
            : expired ? 'expired'
            : ['PENDING', 'PAID'].includes(existingPayment.status)
              ? 'pending'
              : String(existingPayment.status).toLowerCase()
        const paymentForStorage = preservePaymentState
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
          status: webhookProcessed ? orderDocument.data().status : existingPayment.status,
          paymentLinkId: existingPayment.id,
          updatedAt,
        })
        return { ...currentBooking, payosPayment: paymentForStorage, paymentStatus: currentPaymentStatus, updatedAt }
      })
      if (
        !recoveredBooking
        || ['cancelled', 'expired'].includes(recoveredBooking.status)
        || (recoveredBooking.status !== 'pending' && recoveredBooking.status !== 'paid')
        || ['refund_required', 'amount_mismatch'].includes(recoveredBooking.paymentStatus)
        || (recoveredBooking.status !== 'paid' && bookingExpired(recoveredBooking))
      ) {
        try {
          await payos.paymentRequests.cancel(payment.orderCode, 'Booking is no longer active')
        } catch (error) {
          console.error('Không thể hủy link PayOS không còn đơn hàng:', error.code || error.message)
        }
        return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' })
      }
      return response.json(recoveredBooking)
    }
    if (preparation.status !== 200 || preparation.action !== 'create') {
      return response.status(preparation.status).json(preparation.body)
    }

    const booking = preparation.body
    const payment = booking.payosPayment
    const createdPayment = await payos.paymentRequests.create({
      orderCode: payment.orderCode,
      amount: payment.amount,
      description: payment.description,
      buyerEmail: booking.email || undefined,
      items: [{
        name: `Ve xem phim ${booking.movieTitle}`.slice(0, 100),
        quantity: booking.seats.length,
        price: booking.seatPrice,
      }],
      returnUrl: paymentReturnUrl(bookingId, 'returned'),
      cancelUrl: paymentReturnUrl(bookingId, 'cancelled'),
      expiredAt: Math.floor(Date.parse(booking.expiresAt) / 1000),
    })
    const completedPayment = {
      ...payment,
      status: createdPayment.status,
      bin: createdPayment.bin,
      accountNumber: createdPayment.accountNumber,
      accountName: createdPayment.accountName,
      paymentLinkId: createdPayment.paymentLinkId,
      checkoutUrl: createdPayment.checkoutUrl,
      qrCode: createdPayment.qrCode,
    }

    let completedBooking
    if (firestore) {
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
          : createdPayment.status === 'PAID' || createdPayment.status === 'PENDING'
            ? 'pending'
            : String(createdPayment.status).toLowerCase()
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
          status: webhookProcessed ? orderDocument.data().status : alreadyPaid ? 'PAID' : createdPayment.status,
          paymentLinkId: createdPayment.paymentLinkId,
        })
        return { ...currentBooking, payosPayment: paymentForStorage, paymentStatus: currentPaymentStatus, updatedAt }
      })
    } else {
      const currentBooking = inMemoryBookings.get(bookingId)
      if (currentBooking?.payosPayment?.orderCode === payment.orderCode) {
        const alreadyPaid = currentBooking.status === 'paid'
          && currentBooking.paymentMode === 'PAYOS'
          && currentBooking.paymentStatus === 'paid'
        const webhookProcessed = Boolean(currentBooking.payosPayment?.transactionReference)
        const preservePaymentState = webhookProcessed
          || alreadyPaid
          || currentBooking.status !== 'pending'
          || ['refund_required', 'amount_mismatch'].includes(currentBooking.paymentStatus)
        const currentPaymentStatus = preservePaymentState || ['cancelled', 'expired'].includes(currentBooking.status)
          ? currentBooking.paymentStatus
          : createdPayment.status === 'PAID' || createdPayment.status === 'PENDING'
            ? 'pending'
            : String(createdPayment.status).toLowerCase()
        const paymentForStorage = preservePaymentState
          ? { ...completedPayment, ...currentBooking.payosPayment }
          : completedPayment
        completedBooking = {
          ...currentBooking,
          payosPayment: paymentForStorage,
          paymentStatus: currentPaymentStatus,
          updatedAt: new Date().toISOString(),
        }
        inMemoryBookings.set(bookingId, completedBooking)
        inMemoryPayOSOrders.set(payment.orderCode, {
          ...inMemoryPayOSOrders.get(payment.orderCode),
          status: createdPayment.status,
          paymentLinkId: createdPayment.paymentLinkId,
        })
      }
    }

    if (
      !completedBooking
      || ['cancelled', 'expired'].includes(completedBooking.status)
      || (completedBooking.status !== 'pending' && completedBooking.status !== 'paid')
      || ['refund_required', 'amount_mismatch'].includes(completedBooking.paymentStatus)
      || (completedBooking.status !== 'paid' && bookingExpired(completedBooking))
    ) {
      try {
        await payos.paymentRequests.cancel(payment.orderCode, 'Booking is no longer active')
      } catch (error) {
        console.error('Không thể hủy link PayOS của vé đã đóng:', error.code || error.message)
      }
      return response.status(410).json({ code: 'BOOKING_EXPIRED', error: 'Đơn hàng đã hết hạn hoặc đã bị hủy.' })
    }
    return response.json(completedBooking)
  } catch (error) {
    console.error('Không thể tạo link PayOS:', error.code || error.message)
    try {
      if (firestore) {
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
      } else {
        const booking = inMemoryBookings.get(bookingId)
        if (booking?.payosPayment?.status === 'CREATING') {
          const failedBooking = {
            ...booking,
            paymentStatus: 'payment_creation_failed',
            payosPayment: { ...booking.payosPayment, status: 'FAILED' },
            updatedAt: new Date().toISOString(),
          }
          inMemoryBookings.set(bookingId, failedBooking)
          inMemoryPayOSOrders.set(booking.payosPayment.orderCode, {
            ...inMemoryPayOSOrders.get(booking.payosPayment.orderCode),
            status: 'FAILED',
          })
        }
      }
    } catch (stateError) {
      console.error('Không thể lưu trạng thái lỗi tạo link PayOS:', stateError.code || stateError.message)
    }
    return response.status(502).json({
      code: 'PAYOS_CREATE_FAILED',
      error: 'Không thể tạo mã thanh toán PayOS. Đơn hàng vẫn đang giữ ghế đến thời hạn.',
    })
  }
})

app.post('/api/bookings/:id/payment/demo', requireAuth, async (request, response) => {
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

app.post('/api/payments/payos/webhook', async (request, response) => {
  if (!payos) return response.status(503).json({ error: 'PayOS chưa được cấu hình.' })
  try {
    const data = await payos.webhooks.verify(request.body)
    if (data.code !== '00' || data.currency !== 'VND') {
      return response.json({ success: true, ignored: true })
    }
    if (!firestore) return response.status(503).json({ error: 'Firestore chưa được cấu hình để nhận thanh toán PayOS.' })

    const orderCode = Number(data.orderCode)
    if (!Number.isSafeInteger(orderCode)) return response.status(400).json({ error: 'Mã đơn PayOS không hợp lệ.' })
    const now = new Date().toISOString()

    if (firestore) {
      const orderReference = firestore.collection('payos_orders').doc(String(orderCode))
      const result = await firestore.runTransaction(async (transaction) => {
        const orderDocument = await transaction.get(orderReference)
        if (!orderDocument.exists) return { result: 'unknown_order' }
        const order = orderDocument.data()

        const bookingReference = firestore.collection('bookings').doc(order.bookingId)
        const bookingDocument = await transaction.get(bookingReference)
        if (!bookingDocument.exists) return { result: 'missing_booking' }
        const booking = { id: bookingDocument.id, ...bookingDocument.data() }
        if (
          booking.uid !== order.uid
          || booking.paymentMode !== 'PAYOS'
          || booking.payosPayment?.orderCode !== orderCode
        ) {
          return { result: 'booking_mismatch' }
        }
        if (order.paymentLinkId && data.paymentLinkId !== order.paymentLinkId) {
          return { result: 'payment_link_mismatch' }
        }
        if (booking.payosPayment?.transactionReference === data.reference) return { result: 'duplicate' }
        if (booking.status === 'paid') return { result: 'already_paid' }
        if (booking.paymentStatus === 'refund_required') return { result: 'duplicate_late_payment' }
        if (order.amount !== data.amount || booking.total !== data.amount || booking.payosPayment?.amount !== data.amount) {
          const expired = bookingExpired(booking) || ['cancelled', 'expired'].includes(booking.status)
          transaction.update(bookingReference, {
            status: bookingExpired(booking) && booking.status === 'pending' ? 'expired' : booking.status,
            paymentStatus: expired ? 'refund_required' : 'amount_mismatch',
            payosPayment: {
              ...booking.payosPayment,
              status: 'AMOUNT_MISMATCH',
              actualAmount: data.amount,
              transactionReference: data.reference,
              transactionDateTime: data.transactionDateTime,
            },
            updatedAt: now,
          })
          transaction.update(orderReference, {
            status: expired ? 'REFUND_REQUIRED' : 'AMOUNT_MISMATCH',
            paymentLinkId: data.paymentLinkId,
            actualAmount: data.amount,
            transactionReference: data.reference,
            transactionDateTime: data.transactionDateTime,
            updatedAt: now,
          })
          return { result: 'amount_mismatch' }
        }
        const lockReferences = (booking.seats || []).map((seat) => firestore.collection('seat_locks')
          .doc(seatKey(booking.movieId, booking.date, booking.time, seat)))
        const locks = await Promise.all(lockReferences.map((reference) => transaction.get(reference)))
        const expired = bookingExpired(booking)
          || ['cancelled', 'expired'].includes(booking.status)
        const unavailable = locks.some((lock) => (
          !lock.exists
          || lock.data().bookingId !== booking.id
          || !lock.data().expiresAt
          || Date.parse(lock.data().expiresAt) <= Date.now()
        ))
        const paymentDetails = {
          ...booking.payosPayment,
          status: expired || unavailable ? 'PAID_LATE' : 'PAID',
          transactionReference: data.reference,
          transactionDateTime: data.transactionDateTime,
          paymentLinkId: data.paymentLinkId,
        }
        if (expired || unavailable || booking.status !== 'pending') {
          const nextStatus = bookingExpired(booking) && booking.status === 'pending' ? 'expired' : booking.status
          transaction.update(bookingReference, {
            status: nextStatus,
            paymentStatus: 'refund_required',
            payosPayment: paymentDetails,
            updatedAt: now,
          })
          lockReferences.forEach((reference, index) => {
            if (locks[index].exists && locks[index].data().bookingId === booking.id) transaction.delete(reference)
          })
          transaction.update(orderReference, {
            status: 'REFUND_REQUIRED',
            paymentLinkId: data.paymentLinkId,
            transactionReference: data.reference,
            transactionDateTime: data.transactionDateTime,
            updatedAt: now,
          })
          return { result: 'late_payment' }
        }

        transaction.update(bookingReference, {
          status: 'paid',
          paymentStatus: 'paid',
          paymentMode: 'PAYOS',
          payosPayment: paymentDetails,
          paidAt: now,
          updatedAt: now,
        })
        lockReferences.forEach((reference) => transaction.update(reference, { expiresAt: null }))
        transaction.update(orderReference, {
          status: 'PAID',
          paymentLinkId: data.paymentLinkId,
          transactionReference: data.reference,
          transactionDateTime: data.transactionDateTime,
          updatedAt: now,
        })
        return { result: 'paid' }
      })

      if (result.result === 'amount_mismatch') {
        console.error('Số tiền webhook PayOS không khớp booking:', orderCode)
        return response.json({ success: true, result: result.result })
      }
      if (['booking_mismatch', 'payment_link_mismatch'].includes(result.result)) {
        console.error('PayOS webhook không khớp đơn hàng:', result.result, orderCode)
        return response.status(400).json({ error: 'Thông tin webhook không khớp đơn hàng.' })
      }
      return response.json({ success: true, result: result.result })
    }

    const order = inMemoryPayOSOrders.get(orderCode)
    if (!order) return response.json({ success: true, ignored: true })
    const booking = inMemoryBookings.get(order.bookingId)
    if (!booking || booking.uid !== order.uid
      || booking.paymentMode !== 'PAYOS' || booking.payosPayment?.orderCode !== orderCode
      || (order.paymentLinkId && data.paymentLinkId !== order.paymentLinkId)) {
      return response.status(400).json({ error: 'Thông tin webhook không khớp đơn hàng.' })
    }
    if (booking.payosPayment?.transactionReference === data.reference) {
      return response.json({ success: true, result: 'duplicate' })
    }
    if (booking.status === 'paid') return response.json({ success: true, result: 'already_paid' })
    if (booking.paymentStatus === 'refund_required') return response.json({ success: true, result: 'duplicate_late_payment' })
    if (order.amount !== data.amount || booking.total !== data.amount || booking.payosPayment?.amount !== data.amount) {
      const expired = bookingExpired(booking) || ['cancelled', 'expired'].includes(booking.status)
      const mismatchBooking = {
        ...booking,
        status: bookingExpired(booking) && booking.status === 'pending' ? 'expired' : booking.status,
        paymentStatus: expired ? 'refund_required' : 'amount_mismatch',
        payosPayment: {
          ...booking.payosPayment,
          status: 'AMOUNT_MISMATCH',
          actualAmount: data.amount,
          transactionReference: data.reference,
          transactionDateTime: data.transactionDateTime,
        },
        updatedAt: now,
      }
      inMemoryBookings.set(booking.id, mismatchBooking)
      inMemoryPayOSOrders.set(orderCode, {
        ...order,
        status: expired ? 'REFUND_REQUIRED' : 'AMOUNT_MISMATCH',
        actualAmount: data.amount,
        transactionReference: data.reference,
        transactionDateTime: data.transactionDateTime,
      })
      return response.json({ success: true, result: 'amount_mismatch' })
    }
    const expired = bookingExpired(booking) || ['cancelled', 'expired'].includes(booking.status)
    const locksValid = !expired && booking.status === 'pending'
    const paymentDetails = {
      ...booking.payosPayment,
      status: expired || !locksValid || booking.status !== 'pending' ? 'PAID_LATE' : 'PAID',
      transactionReference: data.reference,
      transactionDateTime: data.transactionDateTime,
      paymentLinkId: data.paymentLinkId,
    }
    if (expired || !locksValid || booking.status !== 'pending') {
      const nextStatus = bookingExpired(booking) && booking.status === 'pending' ? 'expired' : booking.status
      const updated = { ...booking, status: nextStatus, paymentStatus: 'refund_required', payosPayment: paymentDetails, updatedAt: now }
      inMemoryBookings.set(booking.id, updated)
      inMemoryPayOSOrders.set(orderCode, { ...order, status: 'REFUND_REQUIRED', transactionReference: data.reference })
      return response.json({ success: true, result: 'late_payment' })
    }
    const updated = { ...booking, status: 'paid', paymentStatus: 'paid', paymentMode: 'PAYOS', payosPayment: paymentDetails, paidAt: now, updatedAt: now }
    inMemoryBookings.set(booking.id, updated)
    inMemoryPayOSOrders.set(orderCode, { ...order, status: 'PAID', transactionReference: data.reference })
    return response.json({ success: true, result: 'paid' })
  } catch (error) {
    console.error('Không thể xác minh webhook PayOS:', error.code || error.message)
    const status = error instanceof WebhookError || error instanceof InvalidSignatureError ? 400 : 500
    return response.status(status).json({
      error: status === 400 ? 'Webhook PayOS không hợp lệ.' : 'Không thể xử lý webhook PayOS lúc này.',
    })
  }
})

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
    bookings = snapshot.docs.map((document) => ({ id: document.id, ...document.data() }))
  } else {
    bookings = [...inMemoryBookings.values()]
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
      && result.body.paymentMode === 'PAYOS'
      && ['PENDING', 'CREATING', 'FAILED'].includes(result.body.payosPayment?.status) && payos) {
      try {
        await payos.paymentRequests.cancel(result.body.payosPayment.orderCode, 'Booking closed by administrator')
      } catch (error) {
        console.error('Không thể hủy link PayOS sau cập nhật Admin:', error.code || error.message)
      }
    }
    return response.status(result.status).json(result.body)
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
  if (['cancelled', 'expired'].includes(updated.status) && updated.paymentMode === 'PAYOS'
    && ['PENDING', 'CREATING', 'FAILED'].includes(updated.payosPayment?.status) && payos) {
    try {
      await payos.paymentRequests.cancel(updated.payosPayment.orderCode, 'Booking closed by administrator')
    } catch (error) {
      console.error('Không thể hủy link PayOS sau cập nhật Admin:', error.code || error.message)
    }
  }
  return response.json(updated)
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

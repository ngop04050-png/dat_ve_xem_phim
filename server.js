import express from 'express'
import cors from 'cors'
import { existsSync, readFileSync } from 'node:fs'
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
      const document = await firestore.collection('bookings').doc(request.params.id).get()
      if (document.exists) booking = { id: document.id, ...document.data() }
    } else {
      booking = inMemoryBookings.get(request.params.id)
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
          return { status: 409, body: { error: 'Vé đã thanh toán DEMO, không thể hủy tại bước này.' } }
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
      return response.status(result.status).json(result.body)
    }

    const booking = inMemoryBookings.get(request.params.id)
    if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    if (booking.uid !== request.authUser.uid) return response.status(403).json({ error: 'Bạn không có quyền hủy vé này.' })
    if (booking.status === 'paid') return response.status(409).json({ error: 'Vé đã thanh toán DEMO, không thể hủy tại bước này.' })
    if (['cancelled', 'expired'].includes(booking.status)) return response.json(booking)
    const expired = booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()
    const updated = {
      ...booking,
      status: expired ? 'expired' : 'cancelled',
      paymentStatus: expired ? 'expired' : 'cancelled',
      updatedAt: new Date().toISOString(),
    }
    inMemoryBookings.set(booking.id, updated)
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
      paymentMode: 'DEMO',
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

        const isExpired = currentBooking.expiresAt && Date.parse(currentBooking.expiresAt) <= Date.now()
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
    if (booking.expiresAt && Date.parse(booking.expiresAt) <= Date.now()) {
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
      revenueDemo: bookings.filter((booking) => booking.status === 'paid').reduce((sum, booking) => sum + Number(booking.total || 0), 0),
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
  if (!['pending', 'paid', 'payment_failed', 'cancelled'].includes(request.body?.status)) {
    return response.status(400).json({ error: 'Trạng thái vé không hợp lệ.' })
  }
  if (firestore) {
    const reference = firestore.collection('bookings').doc(request.params.id)
    const document = await reference.get()
    if (!document.exists) return response.status(404).json({ error: 'Không tìm thấy vé.' })
    await reference.update({ status: request.body.status, updatedAt: new Date().toISOString() })
    if (request.body.status === 'cancelled') {
      const booking = document.data()
      await Promise.all((booking.seats || []).map((seat) => firestore.collection('seat_locks').doc(seatKey(booking.movieId, booking.date, booking.time, seat)).delete()))
    }
    return response.json({ id: request.params.id, ...document.data(), status: request.body.status })
  }
  const booking = inMemoryBookings.get(request.params.id)
  if (!booking) return response.status(404).json({ error: 'Không tìm thấy vé.' })
  const updated = { ...booking, status: request.body.status, updatedAt: new Date().toISOString() }
  inMemoryBookings.set(request.params.id, updated)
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

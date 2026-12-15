import { useEffect, useMemo, useRef, useState } from 'react'
import './App.css'
import { AccountPage, AuthPage } from './AccountPages.jsx'
import { useAuth } from './auth/AuthContext.jsx'
import { authenticatedRequest } from './services/api.js'
import QRCode from 'qrcode'
import TrailerPlayer from './TrailerPlayer.jsx'
import { getMovieTrailerSources } from './services/trailers.js'
import movieSeed from '../data/cinepulse-vietnam-movies-20.json'
import {
  CURRENT_SEAT_PRICE,
  getBookingPriceDetails,
} from '../booking-price.js'
import {
  MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES,
  nextPaymentPollFailureCount,
  shouldPollPayosBooking,
  shouldPollPayosRecovery,
} from '../payment-polling.js'

const Icon = ({ name, size = 20 }) => {
  const paths = {
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    pin: <><path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" /><circle cx="12" cy="10" r="2.5" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    ticket: <><path d="M3 9a3 3 0 0 0 0 6v4h18v-4a3 3 0 0 0 0-6V5H3Z" /><path d="M13 5v14" /></>,
    arrow: <><path d="M5 12h14M14 7l5 5-5 5" /></>,
    copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    alert: <><path d="M10.3 4.1 2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.1a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></>,
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  )
}

const getGenres = (movie) => Array.isArray(movie.genres) ? movie.genres : []

const fallbackMovies = Array.isArray(movieSeed.movies)
  ? movieSeed.movies.filter((movie) => movie.isPublished !== false && typeof movie.posterUrl === 'string' && movie.posterUrl.trim())
  : []

const formatRuntime = (minutes) => {
  if (!Number.isFinite(minutes)) return 'Chưa cập nhật'
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return hours ? `${hours}h ${String(remainder).padStart(2, '0')}m` : `${minutes} phút`
}

const formatValue = (value) => {
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'Chưa cập nhật'
  return value === null || value === undefined || value === '' ? 'Chưa cập nhật' : String(value)
}

const formatPayosReceiptTime = (value) => {
  if (!value) return 'Chưa cập nhật'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? formatValue(value) : date.toLocaleString('vi-VN')
}

const formatPayosAmount = (value) => (
  Number.isSafeInteger(value) && value >= 0
    ? `${value.toLocaleString('vi-VN')}đ`
    : 'Chưa xác định'
)

const getPayosReconciliationStatus = (receipt) => {
  if (!receipt.signedPayloadAvailable) return 'Thiếu payload có chữ ký'
  if (receipt.lastReconciliation?.outcome === 'awaiting_reconciliation'
    || receipt.latestResult === 'awaiting_reconciliation') return 'Chờ đối soát'
  if (receipt.latestResult === 'conflict') return 'Có xung đột dữ liệu'
  return 'Chờ xử lý'
}

const getPayosReconciliationReason = (reason) => ({
  signed_payload_unavailable: 'Không có payload đã ký để xác minh.',
  signature_verification_failed: 'Không xác minh được chữ ký webhook.',
  receipt_identity_mismatch: 'Thông tin receipt không khớp payload.',
  booking_mismatch: 'Booking không khớp đơn hàng PayOS.',
  missing_booking: 'Không tìm thấy booking liên quan.',
  payment_link_mismatch_or_unrecorded: 'paymentLinkId không khớp hoặc chưa được ghi nhận.',
  transaction_reference_mismatch: 'Mã giao dịch không khớp.',
  amount_mismatch: 'Số tiền giao dịch không khớp.',
  late_payment: 'Booking đã hết hạn hoặc không còn ở trạng thái chờ.',
  reconciliation_evidence_incomplete: 'Booking hoặc ghế không còn đủ điều kiện xác nhận.',
  expiry_safety_margin: 'Giao dịch nằm trong khoảng an toàn gần thời điểm hết hạn.',
}[reason] || (reason ? `Lý do: ${reason}` : 'Chưa có thông tin bổ sung.'))

const formatReleaseDate = (date) => {
  const match = typeof date === 'string' && date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  return match ? `${match[3]}/${match[2]}/${match[1]}` : 'Chưa cập nhật'
}

const WEEKDAY_LABELS = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7']
const DEMO_PAYMENT_METHODS = [
  { id: 'bank_transfer_demo', title: 'Chuyển khoản ngân hàng', detail: 'Mô phỏng giao dịch chuyển khoản, không cần nhập thông tin tài khoản.' },
  { id: 'wallet_demo', title: 'Ví điện tử', detail: 'Mô phỏng thanh toán qua ví, không kết nối ứng dụng ví thật.' },
  { id: 'card_demo', title: 'Thẻ ngân hàng', detail: 'Mô phỏng thanh toán thẻ, không yêu cầu số thẻ, mật khẩu hoặc OTP.' },
]

const getLocalDateKey = (date) => {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const getBookingDateDetails = (value) => {
  const date = new Date(`${value}T12:00:00`)
  return {
    day: date.getDate(),
    weekday: WEEKDAY_LABELS[date.getDay()],
    label: `${date.getDate()} Th${date.getMonth() + 1}`,
  }
}

const formatBookingDate = (value) => value ? getBookingDateDetails(value).label : 'Chưa cập nhật'

const SHOWTIME_OPTIONS = ['14:30', '17:00', '19:30', '21:45']
const generateBookingDates = (startDate) => Array.from({ length: 14 }, (_, offset) => {
  const date = new Date(`${startDate}T12:00:00`)
  date.setDate(date.getDate() + offset)
  const value = getLocalDateKey(date)
  return { value, ...getBookingDateDetails(value), showtimes: SHOWTIME_OPTIONS }
})

const getStatusLabel = (status) => {
  if (status === 'now_showing') return 'ĐANG CHIẾU'
  if (status === 'upcoming') return 'SẮP CHIẾU'
  return 'CHƯA CẬP NHẬT'
}

const getPayosTerminalState = (booking) => {
  if (booking?.paymentMode !== 'PAYOS') return null
  const paymentStatus = String(booking?.paymentStatus || '').toLowerCase()
  const linkStatus = String(booking?.payosPayment?.status || '').toUpperCase()
  if (booking?.status === 'expired' || paymentStatus === 'expired' || linkStatus === 'EXPIRED') {
    return {
      result: 'expired',
      message: 'Payment link PayOS đã hết hạn. Đơn hàng này không thể tiếp tục thanh toán.',
    }
  }
  if (booking?.status === 'cancelled' || paymentStatus === 'cancelled' || linkStatus === 'CANCELLED') {
    return {
      result: 'cancelled',
      message: 'Payment link PayOS đã bị hủy. Đơn hàng này không thể tiếp tục thanh toán.',
    }
  }
  if (
    ['failed', 'payment_creation_failed'].includes(paymentStatus)
    || booking?.status === 'payment_failed'
    || linkStatus === 'FAILED'
  ) {
    return {
      result: 'failed',
      message: 'Không thể xác minh payment link. Hãy kiểm tra lại thủ công trước khi tiếp tục.',
    }
  }
  return null
}

const isAwaitingPayosWebhook = (booking) => (
  booking?.status === 'pending'
  && booking.paymentMode === 'PAYOS'
  && booking.payosPayment?.status === 'PAID'
  && !booking.payosPayment.transactionReference
  && booking.payosPayment.actualAmount == null
)

function MovieCards({ movies, onDetail, onBook }) {
  return movies.map((movie) => (
    <article className="movie-card" key={movie.id}>
      <button className="poster-button" onClick={() => onDetail(movie)} aria-label={`Xem ${movie.title}`}>
        <div className="poster-wrap">
          {movie.posterUrl
            ? <img src={movie.posterUrl} alt={`Poster ${movie.title}`} loading="lazy" />
            : <div className="poster-placeholder"><span>Poster chưa cập nhật</span></div>}
          {movie.ageRating && <span className="rating-badge">{movie.ageRating}</span>}
        </div>
      </button>
      <div className="movie-card-body">
        <div className="movie-card-copy">
          <h3>{movie.title}</h3>
          <p>{formatValue(getGenres(movie))} · {formatRuntime(movie.runtimeMinutes)}</p>
        </div>
        <div className="card-actions">
          <button className="detail-button" type="button" onClick={() => onDetail(movie)}>Chi tiết</button>
          <button className="card-book-button" type="button" onClick={() => onBook(movie)}>Đặt vé</button>
        </div>
      </div>
    </article>
  ))
}

function HomeMovieCard({ movie, onDetail, onBook, onTrailer }) {
  const { videoUrl, youtubeVideoId } = getMovieTrailerSources(movie)
  const hasTrailer = Boolean(videoUrl || youtubeVideoId)

  return (
    <article className="home-movie-card">
      <button className="home-poster-button" type="button" onClick={() => onDetail(movie)} aria-label={`Chi tiết phim ${movie.title}`}>
        <div className="home-poster-frame">
          <img src={movie.posterUrl} alt={`Poster ${movie.title}`} loading="lazy" />
          {movie.ageRating && <span className="home-age-rating">{movie.ageRating}</span>}
        </div>
      </button>
      <div className="home-card-content">
        <h3>{movie.title}</h3>
        <p>{formatReleaseDate(movie.releaseDate)} <span aria-hidden="true">·</span> {formatRuntime(movie.runtimeMinutes)}</p>
        <div className="home-card-actions">
          <button type="button" disabled={!hasTrailer} onClick={(event) => onTrailer(movie, event)}>Trailer</button>
          <button type="button" onClick={() => onDetail(movie)}>Chi tiết</button>
          <button className="home-card-book" type="button" onClick={() => onBook(movie)}>Đặt vé</button>
        </div>
      </div>
    </article>
  )
}

function AdminPage({ user, onNavigate }) {
  const [tab, setTab] = useState('dashboard')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [stats, setStats] = useState(null)
  const [bookings, setBookings] = useState([])
  const [users, setUsers] = useState([])
  const [movies, setMovies] = useState([])
  const [showtimes, setShowtimes] = useState([])
  const [showtimeText, setShowtimeText] = useState('')
  const [search, setSearch] = useState('')
  const [newMovie, setNewMovie] = useState({ title: '', status: 'now_showing', genres: '', posterUrl: '' })
  const [reconciliationPage, setReconciliationPage] = useState({ receipts: [], nextCursor: null })
  const [reconciliationCursors, setReconciliationCursors] = useState([null])
  const [reconciliationLoading, setReconciliationLoading] = useState(false)
  const [reconciliationError, setReconciliationError] = useState('')
  const [reconciliationNotice, setReconciliationNotice] = useState(null)
  const [reconciliationActionId, setReconciliationActionId] = useState('')
  const reconciliationRequestRef = useRef(false)
  const reconciliationActionRef = useRef(new Set())

  const loadReconciliationPage = async (cursor = null) => {
    if (reconciliationRequestRef.current) return false
    reconciliationRequestRef.current = true
    setReconciliationLoading(true)
    setReconciliationError('')
    try {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      const result = await authenticatedRequest(
        `/api/admin/payos/reconciliation${query}`,
        user,
      )
      if (!Array.isArray(result.receipts)) {
        throw new Error('Dữ liệu đối soát PayOS không hợp lệ.')
      }
      setReconciliationPage({
        receipts: result.receipts,
        nextCursor: typeof result.nextCursor === 'string' ? result.nextCursor : null,
      })
      return true
    } catch (requestError) {
      setReconciliationError(requestError.message || 'Không thể tải danh sách đối soát PayOS.')
      return false
    } finally {
      reconciliationRequestRef.current = false
      setReconciliationLoading(false)
    }
  }

  const loadTab = async (nextTab = tab) => {
    if (nextTab === 'payos-reconciliation') {
      setLoading(false)
      setError('')
      const currentCursor = reconciliationCursors[reconciliationCursors.length - 1]
      await loadReconciliationPage(currentCursor)
      return
    }
    setLoading(true)
    setError('')
    try {
      if (nextTab === 'dashboard') setStats(await authenticatedRequest('/api/admin/stats', user))
      if (nextTab === 'bookings') setBookings(await authenticatedRequest('/api/admin/bookings', user))
      if (nextTab === 'users') setUsers(await authenticatedRequest('/api/admin/users', user))
      if (nextTab === 'movies') setMovies(await authenticatedRequest('/api/admin/movies', user))
      if (nextTab === 'showtimes') {
        const times = await authenticatedRequest('/api/admin/showtimes', user)
        setShowtimes(times)
        setShowtimeText(times.join(', '))
      }
    } catch (requestError) {
      setError(requestError.message || 'Không thể tải dữ liệu quản trị.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadTab(tab)
  }, [tab])

  const changeTab = (nextTab) => setTab(nextTab)

  const saveShowtimes = async (event) => {
    event.preventDefault()
    setError('')
    try {
      const times = await authenticatedRequest('/api/admin/showtimes', user, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ showtimes: showtimeText.split(',').map((value) => value.trim()).filter(Boolean) }),
      })
      setShowtimes(times)
      setShowtimeText(times.join(', '))
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const addMovie = async (event) => {
    event.preventDefault()
    setError('')
    try {
      const created = await authenticatedRequest('/api/admin/movies', user, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newMovie.title,
          status: newMovie.status,
          genres: newMovie.genres.split(',').map((value) => value.trim()).filter(Boolean),
          posterUrl: newMovie.posterUrl || null,
        }),
      })
      setMovies((current) => [...current, created])
      setNewMovie({ title: '', status: 'now_showing', genres: '', posterUrl: '' })
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const deleteMovie = async (movie) => {
    if (!window.confirm(`Ẩn phim "${movie.title}" khỏi website?`)) return
    try {
      await authenticatedRequest(`/api/admin/movies/${encodeURIComponent(movie.id)}`, user, { method: 'DELETE' })
      setMovies((current) => current.filter((item) => item.id !== movie.id))
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const editMovie = async (movie) => {
    const title = window.prompt('Tên phim', movie.title)
    if (title === null) return
    try {
      const updated = await authenticatedRequest(`/api/admin/movies/${encodeURIComponent(movie.id)}`, user, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim() || movie.title }),
      })
      setMovies((current) => current.map((item) => item.id === updated.id ? updated : item))
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const updateBooking = async (booking, status) => {
    try {
      const updated = await authenticatedRequest(`/api/admin/bookings/${encodeURIComponent(booking.id)}`, user, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      setBookings((current) => current.map((item) => item.id === updated.id ? updated : item))
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const goToReconciliationPage = async (cursor, direction) => {
    if (reconciliationLoading || !await loadReconciliationPage(cursor)) return
    setReconciliationCursors((current) => (
      direction === 'next' ? [...current, cursor] : current.slice(0, -1)
    ))
    setReconciliationNotice(null)
  }

  const reconcilePayosReceipt = async (receipt) => {
    const actionId = `${receipt.groupId}:${receipt.eventId}`
    if (reconciliationActionRef.current.has(actionId)) return
    if (!window.confirm(
      `Thực hiện đối soát đơn hàng ${formatValue(receipt.auditPayload?.orderCode)}? `
      + 'Backend sẽ chỉ xác nhận booking nếu chữ ký, giao dịch và điều kiện ghế hợp lệ.',
    )) return

    reconciliationActionRef.current.add(actionId)
    setReconciliationActionId(actionId)
    setReconciliationNotice(null)
    try {
      const result = await authenticatedRequest(
        `/api/admin/payos/reconciliation/${encodeURIComponent(receipt.groupId)}/${encodeURIComponent(receipt.eventId)}`,
        user,
        { method: 'POST' },
      )
      if (result.success === true && result.result === 'paid') {
        setReconciliationNotice({
          type: 'success',
          text: 'Đã xác nhận thanh toán hợp lệ. Booking được cập nhật bởi backend.',
        })
      } else if (result.alreadyProcessed === true || result.result === 'duplicate') {
        setReconciliationNotice({
          type: 'info',
          text: 'Receipt đã được xử lý trước đó. Lần này không xác nhận thanh toán mới.',
        })
      } else if (result.result === 'awaiting_reconciliation') {
        setReconciliationNotice({
          type: 'warning',
          text: `Chưa thể xác nhận thanh toán. ${getPayosReconciliationReason(result.reason)}`,
        })
      } else {
        setReconciliationNotice({
          type: 'warning',
          text: 'Backend chưa xác nhận thanh toán; cần kiểm tra thêm bằng chứng.',
        })
      }
    } catch (requestError) {
      const responseBody = requestError.responseBody || {}
      if (responseBody.result === 'awaiting_reconciliation') {
        setReconciliationNotice({
          type: 'warning',
          text: `Đang chờ đối soát, chưa xác nhận thanh toán. ${getPayosReconciliationReason(responseBody.reason)}`,
        })
      } else if (responseBody.alreadyProcessed === true || responseBody.result === 'duplicate') {
        setReconciliationNotice({
          type: 'info',
          text: 'Receipt đã được xử lý trước đó. Lần này không xác nhận thanh toán mới.',
        })
      } else {
        setReconciliationNotice({
          type: 'error',
          text: requestError.message || 'Không thể thực hiện đối soát PayOS.',
        })
      }
    } finally {
      reconciliationActionRef.current.delete(actionId)
      setReconciliationActionId('')
      const currentCursor = reconciliationCursors[reconciliationCursors.length - 1]
      await loadReconciliationPage(currentCursor)
    }
  }

  const filteredMovies = movies.filter((movie) => movie.title.toLowerCase().includes(search.trim().toLowerCase()))

  return (
    <section className="admin-page">
      <div className="admin-heading">
        <div><span className="eyebrow red">CINEPULSE</span><h1>Trang quản trị</h1></div>
        <button className="secondary" type="button" onClick={() => onNavigate('/')}>Về website</button>
      </div>
      <div className="admin-layout">
        <aside className="admin-nav" aria-label="Menu quản trị">
          {[
            ['dashboard', 'Tổng quan'],
            ['movies', 'Quản lý phim'],
            ['showtimes', 'Suất chiếu'],
            ['bookings', 'Đặt vé'],
            ['users', 'Người dùng'],
            ['payos-reconciliation', 'Đối soát PayOS'],
          ].map(([value, label]) => (
            <button className={tab === value ? 'active' : ''} type="button" key={value} onClick={() => changeTab(value)}>{label}</button>
          ))}
        </aside>
        <div className="admin-content">
          {loading ? <div className="page-state" role="status">Đang tải dữ liệu…</div> : error ? (
            <div className="error-state admin-error" role="alert"><span>{error}</span><button type="button" onClick={() => loadTab()}>Thử lại</button></div>
          ) : (
            <>
              {tab === 'dashboard' && stats && (
                <div className="admin-stats">
                  <article><span>Tổng phim</span><strong>{stats.movies}</strong></article>
                  <article><span>Tổng vé</span><strong>{stats.bookings}</strong></article>
                  <article><span>Tổng người dùng</span><strong>{stats.users}</strong></article>
                  <article><span>Vé đã thanh toán</span><strong>{stats.paidBookings}</strong></article>
                  <article><span>Doanh thu</span><strong>{Number(stats.revenue).toLocaleString('vi-VN')}đ</strong></article>
                </div>
              )}
              {tab === 'movies' && (
                <div>
                  <div className="admin-toolbar"><h2>Quản lý phim</h2><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tìm theo tên phim" aria-label="Tìm phim" /></div>
                  <form className="admin-form" onSubmit={addMovie}>
                    <input required value={newMovie.title} onChange={(event) => setNewMovie((value) => ({ ...value, title: event.target.value }))} placeholder="Tên phim" />
                    <select value={newMovie.status} onChange={(event) => setNewMovie((value) => ({ ...value, status: event.target.value }))}>
                      <option value="now_showing">Đang chiếu</option>
                      <option value="upcoming">Sắp chiếu</option>
                    </select>
                    <input value={newMovie.genres} onChange={(event) => setNewMovie((value) => ({ ...value, genres: event.target.value }))} placeholder="Thể loại, cách nhau bởi dấu phẩy" />
                    <input value={newMovie.posterUrl} onChange={(event) => setNewMovie((value) => ({ ...value, posterUrl: event.target.value }))} placeholder="Poster URL (tùy chọn)" />
                    <button className="primary" type="submit">Thêm phim</button>
                  </form>
                  <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Tên phim</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>
                    {filteredMovies.map((movie) => <tr key={movie.id}><td>{movie.title}</td><td>{movie.isPublished === false ? 'Đã ẩn' : getStatusLabel(movie.status)}</td><td><button type="button" onClick={() => editMovie(movie)}>Sửa</button>{movie.isPublished !== false && <button type="button" onClick={() => deleteMovie(movie)}>Ẩn</button>}</td></tr>)}
                  </tbody></table></div>
                </div>
              )}
              {tab === 'showtimes' && (
                <div>
                  <h2>Quản lý suất chiếu</h2>
                  <p className="account-intro">Nhập các giờ chiếu, cách nhau bằng dấu phẩy.</p>
                  <form className="admin-form" onSubmit={saveShowtimes}>
                    <input style={{ gridColumn: '1 / -1' }} value={showtimeText} onChange={(event) => setShowtimeText(event.target.value)} placeholder="Ví dụ: 14:30, 17:00, 19:30, 21:45" required />
                    <button className="primary" type="submit">Lưu suất chiếu</button>
                  </form>
                  <div className="legend">{showtimes.map((time) => <span key={time}><i className="available" />{time}</span>)}</div>
                </div>
              )}
              {tab === 'bookings' && (
                <div><h2>Quản lý đặt vé</h2><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Mã vé</th><th>Khách hàng</th><th>Phim / Suất</th><th>Ghế</th><th>Tổng</th><th>Trạng thái</th></tr></thead><tbody>
                  {bookings.map((booking) => (
                    <tr key={booking.id}>
                      <td>{booking.id}</td>
                      <td>{booking.email || booking.uid}</td>
                      <td>{booking.movieTitle}<br />{booking.date} · {booking.time}</td>
                      <td>{booking.seats?.join(', ')}</td>
                      <td>{Number(booking.total || 0).toLocaleString('vi-VN')}đ</td>
                      <td>
                        <select value={booking.status} disabled={booking.status === 'paid'} onChange={(event) => updateBooking(booking, event.target.value)}>
                          <option value="pending">Chờ thanh toán</option>
                          <option value="paid" disabled>Đã thanh toán (PayOS xác nhận)</option>
                          <option value="payment_failed">Thất bại</option>
                          <option value="expired">Hết hạn</option>
                          <option value="cancelled">Đã hủy</option>
                        </select>
                        {booking.paymentStatus === 'refund_required' && (
                          <small className="admin-payment-alert">
                            Thanh toán muộn - cần xử lý hoàn tiền {booking.payosPayment?.transactionReference || ''}
                          </small>
                        )}
                        {booking.paymentStatus === 'amount_mismatch' && (
                          <small className="admin-payment-alert">Số tiền không khớp - cần kiểm tra</small>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody></table></div></div>
              )}
              {tab === 'users' && (
                <div><h2>Người dùng</h2><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Email</th><th>Tên</th><th>UID</th><th>Vai trò</th></tr></thead><tbody>
                  {users.map((account) => <tr key={account.uid}><td>{account.email || '—'}</td><td>{account.displayName || '—'}</td><td>{account.uid}</td><td>{account.admin ? 'Admin' : 'Người dùng'}</td></tr>)}
                </tbody></table></div></div>
              )}
              {tab === 'payos-reconciliation' && (
                <section className="payos-reconciliation" aria-labelledby="payos-reconciliation-title">
                  <div className="admin-toolbar payos-reconciliation-heading">
                    <div>
                      <h2 id="payos-reconciliation-title">Đối soát PayOS</h2>
                      <p className="account-intro">Chỉ receipt đang chờ hoặc chưa đủ bằng chứng được hiển thị.</p>
                    </div>
                    <button className="secondary" type="button" disabled={reconciliationLoading || Boolean(reconciliationActionId)} onClick={() => loadReconciliationPage(reconciliationCursors[reconciliationCursors.length - 1])}>
                      {reconciliationLoading ? 'Đang tải…' : 'Tải lại'}
                    </button>
                  </div>
                  {reconciliationError && (
                    <div className="error-state admin-error" role="alert">
                      <span>{reconciliationError}</span>
                      <button type="button" disabled={reconciliationLoading} onClick={() => loadReconciliationPage(reconciliationCursors[reconciliationCursors.length - 1])}>Thử lại</button>
                    </div>
                  )}
                  {reconciliationNotice && (
                    <div className={`payos-reconciliation-notice ${reconciliationNotice.type}`} role={reconciliationNotice.type === 'error' ? 'alert' : 'status'}>
                      {reconciliationNotice.text}
                    </div>
                  )}
                  {reconciliationLoading ? (
                    <div className="page-state" role="status">Đang tải giao dịch chờ đối soát…</div>
                  ) : reconciliationError ? null : reconciliationPage.receipts.length === 0 ? (
                    <div className="page-state">Không có giao dịch đang chờ đối soát ở trang này.</div>
                  ) : (
                    <div className="payos-reconciliation-list">
                      {reconciliationPage.receipts.map((receipt) => {
                        const actionId = `${receipt.groupId}:${receipt.eventId}`
                        const audit = receipt.auditPayload || {}
                        const details = receipt.details || {}
                        const reason = receipt.lastReconciliation?.reason || receipt.latestReason
                        return (
                          <article className="payos-reconciliation-card" key={actionId}>
                            <div className="payos-reconciliation-card-heading">
                              <span className={`payos-reconciliation-status ${receipt.signedPayloadAvailable ? 'pending' : 'unavailable'}`}>
                                {getPayosReconciliationStatus(receipt)}
                              </span>
                              <time dateTime={receipt.receivedAt || undefined}>
                                Nhận webhook: {formatPayosReceiptTime(receipt.receivedAt)}
                              </time>
                            </div>
                            <dl className="payos-reconciliation-fields">
                              <div><dt>Mã đơn hàng</dt><dd>{formatValue(audit.orderCode ?? receipt.orderCode)}</dd></div>
                              <div><dt>Số tiền giao dịch</dt><dd>{formatPayosAmount(audit.amount)}</dd></div>
                              <div><dt>Mã giao dịch PayOS</dt><dd>{formatValue(audit.reference ?? receipt.reference)}</dd></div>
                              <div><dt>paymentLinkId</dt><dd>{formatValue(audit.paymentLinkId ?? receipt.paymentLinkId)}</dd></div>
                            </dl>
                            <details className="payos-reconciliation-details">
                              <summary>Xem chi tiết</summary>
                              <dl className="payos-reconciliation-detail-fields">
                                <div><dt>Trạng thái webhook</dt><dd>{formatValue(receipt.latestResult)}</dd></div>
                                <div><dt>Lý do gần nhất</dt><dd>{getPayosReconciliationReason(reason)}</dd></div>
                                <div><dt>Thời điểm giao dịch</dt><dd>{formatPayosReceiptTime(audit.transactionDateTime)}</dd></div>
                                <div><dt>Tiền tệ / mã phản hồi</dt><dd>{formatValue(audit.currency)} / {formatValue(audit.code)}</dd></div>
                                {audit.description && <div><dt>Nội dung giao dịch</dt><dd>{audit.description}</dd></div>}
                                {Array.isArray(details.expectedAmounts) && (
                                  <div><dt>Số tiền kỳ vọng</dt><dd>{details.expectedAmounts.map(formatPayosAmount).join(', ')}</dd></div>
                                )}
                                {Array.isArray(details.recordedAmounts) && (
                                  <div><dt>Số tiền đã ghi nhận</dt><dd>{details.recordedAmounts.map((amount) => amount === null ? 'Chưa ghi nhận' : formatPayosAmount(amount)).join(', ')}</dd></div>
                                )}
                                {receipt.lastReconciliation?.attemptedAt && (
                                  <div><dt>Lần đối soát gần nhất</dt><dd>{formatPayosReceiptTime(receipt.lastReconciliation.attemptedAt)}</dd></div>
                                )}
                              </dl>
                            </details>
                            <div className="payos-reconciliation-actions">
                              {!receipt.signedPayloadAvailable && (
                                <span className="account-intro">Không thể xác minh receipt này vì payload có chữ ký không còn sẵn có.</span>
                              )}
                              <button
                                className="primary"
                                type="button"
                                disabled={!receipt.signedPayloadAvailable || Boolean(reconciliationActionId) || reconciliationLoading}
                                onClick={() => reconcilePayosReceipt(receipt)}
                              >
                                {reconciliationActionId === actionId ? 'Đang đối soát…' : 'Thực hiện đối soát'}
                              </button>
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  )}
                  <nav className="payos-reconciliation-pagination" aria-label="Phân trang giao dịch đối soát">
                    <button
                      className="secondary"
                      type="button"
                      disabled={reconciliationLoading || Boolean(reconciliationActionId) || reconciliationCursors.length <= 1}
                      onClick={() => goToReconciliationPage(
                        reconciliationCursors[reconciliationCursors.length - 2],
                        'previous',
                      )}
                    >
                      Trang trước
                    </button>
                    <span>Trang {reconciliationCursors.length}</span>
                    <button
                      className="secondary"
                      type="button"
                      disabled={reconciliationLoading || Boolean(reconciliationActionId) || !reconciliationPage.nextCursor}
                      onClick={() => goToReconciliationPage(reconciliationPage.nextCursor, 'next')}
                    >
                      Trang sau
                    </button>
                  </nav>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

function App() {
  const { user, loading: authLoading, signOut } = useAuth()
  const [movies, setMovies] = useState(() => fallbackMovies)
  const [moviesLoading, setMoviesLoading] = useState(() => fallbackMovies.length === 0)
  const [moviesError, setMoviesError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [selectedMovie, setSelectedMovie] = useState(() => fallbackMovies.find((movie) => movie.status === 'now_showing') ?? fallbackMovies[0] ?? null)
  const [selectedTime, setSelectedTime] = useState('19:30')
  const [todayDate] = useState(() => getLocalDateKey(new Date()))
  const [bookingDates] = useState(() => generateBookingDates(getLocalDateKey(new Date())))
  const [selectedDate, setSelectedDate] = useState(() => {
    return generateBookingDates(getLocalDateKey(new Date())).find((date) => date.value >= getLocalDateKey(new Date()) && date.showtimes.length > 0)?.value ?? ''
  })
  const [selectedSeats, setSelectedSeats] = useState([])
  const [step, setStep] = useState(1)
  const [search, setSearch] = useState('')
  const [genreFilter, setGenreFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [pathname, setPathname] = useState(window.location.pathname)
  const [homeSchedule, setHomeSchedule] = useState(null)
  const [homeScheduleDate, setHomeScheduleDate] = useState(todayDate)
  const [homeScheduleLoading, setHomeScheduleLoading] = useState(false)
  const [homeScheduleError, setHomeScheduleError] = useState('')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const [accountError, setAccountError] = useState('')
  const [bookingError, setBookingError] = useState('')
  const [bookingSending, setBookingSending] = useState(false)
  const [savedBooking, setSavedBooking] = useState(null)
  const [payosLinkVerified, setPayosLinkVerified] = useState(false)
  const [bookingStatusPollingPaused, setBookingStatusPollingPaused] = useState(false)
  const [payosRecoveryPollingPaused, setPayosRecoveryPollingPaused] = useState(false)
  const [occupiedSeats, setOccupiedSeats] = useState(new Set())
  const [paymentSending, setPaymentSending] = useState(false)
  const [paymentMethod, setPaymentMethod] = useState(DEMO_PAYMENT_METHODS[0].id)
  const [paymentResult, setPaymentResult] = useState('')
  const [payosQrImage, setPayosQrImage] = useState('')
  const [payosQrError, setPayosQrError] = useState('')
  const [copiedPayosField, setCopiedPayosField] = useState('')
  const bookingRequestRef = useRef(false)
  const paymentRequestRef = useRef(false)
  const bookingStatusPollRef = useRef(null)
  const bookingStatusPollFailuresRef = useRef(0)
  const payosRecoveryPollFailuresRef = useRef(0)
  const payosVerifiedPaymentRef = useRef(null)
  const retryPaymentStatusPolling = () => {
    bookingStatusPollFailuresRef.current = 0
    payosRecoveryPollFailuresRef.current = 0
    setBookingStatusPollingPaused(false)
    setPayosRecoveryPollingPaused(false)
    setBookingError('')
  }
  const [adminAllowed, setAdminAllowed] = useState(null)
  const [bookings, setBookings] = useState([])
  const [bookingsLoading, setBookingsLoading] = useState(false)
  const [bookingsError, setBookingsError] = useState('')
  const [bookingsAttempt, setBookingsAttempt] = useState(0)
  const [trailerModalState, setTrailerModalState] = useState('closed')
  const [trailerMovie, setTrailerMovie] = useState(null)
  const trailerTriggerRef = useRef(null)
  const trailerCloseButtonRef = useRef(null)

  useEffect(() => {
    let active = true
    fetch('/api/movies')
      .then((res) => {
        if (!res.ok) throw new Error(`Không tải được danh sách phim (${res.status})`)
        return res.json()
      })
      .then((data) => {
        if (!Array.isArray(data)) throw new Error('Dữ liệu danh sách phim không hợp lệ')
        if (active) {
          setMovies(data)
          setSelectedMovie((current) => current ?? data.find((movie) => movie.status === 'now_showing') ?? data[0] ?? null)
        }
      })
      .catch((error) => {
        // Keep the bundled movie catalog visible if the API is waking up or temporarily unavailable.
        if (active && !fallbackMovies.length) setMoviesError(error.message || 'Đã xảy ra lỗi khi tải phim')
      })
      .finally(() => {
        if (active) setMoviesLoading(false)
      })
    return () => { active = false }
  }, [loadAttempt])

  useEffect(() => {
    const handlePopState = () => {
      setPathname(window.location.pathname)
      setStep(1)
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  useEffect(() => {
    if (trailerModalState === 'closed') {
      trailerTriggerRef.current?.focus()
      return undefined
    }

    const previousOverflow = document.body.style.overflow
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setTrailerModalState('closing')
    }
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', handleKeyDown)

    if (trailerModalState === 'open') trailerCloseButtonRef.current?.focus()

    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [trailerModalState])

  useEffect(() => {
    if (trailerModalState !== 'closing') return undefined

    const timeout = window.setTimeout(() => {
      setTrailerModalState('closed')
      setTrailerMovie(null)
    }, 180)
    return () => window.clearTimeout(timeout)
  }, [trailerModalState])

  const navigate = (path) => {
    const target = new URL(path, window.location.origin)
    if (target.origin !== window.location.origin) return
    const nextPath = `${target.pathname}${target.search}`
    if (`${window.location.pathname}${window.location.search}` !== nextPath) window.history.pushState({}, '', nextPath)
    setPathname(target.pathname)
    setStep(1)
    setMobileMenuOpen(false)
    window.scrollTo({ top: 0, behavior: 'instant' })
  }

  const scrollToHomeSection = (sectionId) => {
    setMobileMenuOpen(false)
    if (isHome) {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    navigate('/')
    window.setTimeout(() => document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80)
  }

  const detailMatch = pathname.match(/^\/movies\/([^/]+)$/)
  const detailMovie = detailMatch ? movies.find((movie) => String(movie.id) === detailMatch[1]) : null
  const detailTrailerSources = detailMovie ? getMovieTrailerSources(detailMovie) : null
  const detailHasTrailer = Boolean(detailTrailerSources?.videoUrl || detailTrailerSources?.youtubeVideoId)
  const bookingMatch = pathname.match(/^\/booking\/([^/]+)$/)
  const bookingMovie = bookingMatch ? movies.find((movie) => String(movie.id) === bookingMatch[1]) : null
  const activeMovie = bookingMovie || detailMovie || selectedMovie
  const activeTrailerSources = activeMovie ? getMovieTrailerSources(activeMovie) : null
  const availableDates = bookingDates.filter((date) => date.value >= todayDate && date.showtimes.length > 0)
  const selectedDateOption = availableDates.find((date) => date.value === selectedDate)
  const availableShowtimes = selectedDateOption?.showtimes ?? []
  const availableShowtimesKey = availableShowtimes.join('|')
  const activeMovieId = activeMovie?.id
  const isMovieList = pathname === '/movies'
  const isAuthPage = ['/login', '/register', '/forgot-password'].includes(pathname)
  const accountPage = pathname === '/profile' ? 'profile' : pathname === '/bookings' ? 'bookings' : null
  const isAdminPage = pathname === '/admin'
  const isBookingPage = (Boolean(bookingMatch) && step < 3) || step === 2
  const isPaymentPage = step === 3
  const isConfirmationPage = step === 4
  const awaitingPayosWebhook = isAwaitingPayosWebhook(savedBooking)
  const savedBookingId = savedBooking?.id
  const shouldPollBookingStatus = shouldPollPayosBooking(savedBooking, awaitingPayosWebhook)
  const shouldPollRecoveryStatus = shouldPollPayosRecovery(savedBooking)

  useEffect(() => {
    if (!activeMovieId || !selectedDate || !availableShowtimesKey.split('|').includes(selectedTime)) return undefined
    let active = true
    setOccupiedSeats(new Set())
    fetch(`/api/seats/${encodeURIComponent(activeMovieId)}?date=${encodeURIComponent(selectedDate)}&time=${encodeURIComponent(selectedTime)}`)
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Không thể kiểm tra ghế còn trống.')))
      .then((data) => {
        if (active) setOccupiedSeats(new Set(Array.isArray(data.occupied) ? data.occupied : []))
      })
      .catch(() => {
        if (active) setOccupiedSeats(new Set())
      })
    return () => { active = false }
  }, [activeMovieId, selectedDate, selectedTime, availableShowtimesKey])

  const filteredMovies = useMemo(
    () => movies.filter((movie) => {
      const matchesSearch = movie.title.toLowerCase().includes(search.trim().toLowerCase())
      const matchesGenre = genreFilter === 'all' || getGenres(movie).includes(genreFilter)
      const matchesStatus = statusFilter === 'all' || movie.status === statusFilter
      return matchesSearch && matchesGenre && matchesStatus
    }),
    [movies, search, genreFilter, statusFilter],
  )
  const genres = [...new Set(movies.flatMap(getGenres))].sort((a, b) => a.localeCompare(b, 'vi'))
  const isHome = pathname === '/' || pathname === '/index.html'
  const homeMovies = movies.filter((movie) => movie.title.toLowerCase().includes(search.trim().toLowerCase()))
  const nowShowingMovies = homeMovies.filter((movie) => movie.status === 'now_showing')
  const upcomingMovies = homeMovies.filter((movie) => movie.status === 'upcoming')
  const familyMovies = homeMovies.filter((movie) => getGenres(movie).some((genre) => genre.toLocaleLowerCase('vi').includes('gia đình')))
  const homeScheduleDates = homeSchedule?.dates ?? []
  const selectedHomeScheduleDate = homeScheduleDates.find((date) => date.value === homeScheduleDate) ?? homeScheduleDates[0]

  useEffect(() => {
    if (!isHome || !activeMovieId) return undefined

    let active = true
    setHomeSchedule(null)
    setHomeScheduleError('')
    setHomeScheduleLoading(true)
    fetch(`/api/showtimes/${encodeURIComponent(activeMovieId)}`)
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Không tải được lịch chiếu.')))
      .then((data) => {
        if (!Array.isArray(data.dates)) throw new Error('Dữ liệu lịch chiếu không hợp lệ.')
        if (active) {
          setHomeSchedule(data)
          setHomeScheduleDate((current) => data.dates.some((date) => date.value === current) ? current : data.dates[0]?.value || '')
        }
      })
      .catch((error) => {
        if (active) setHomeScheduleError(error.message || 'Không thể tải lịch chiếu.')
      })
      .finally(() => {
        if (active) setHomeScheduleLoading(false)
      })

    return () => { active = false }
  }, [activeMovieId, isHome])

  useEffect(() => {
    if (authLoading || user || !accountPage) return
    const returnTo = `${window.location.pathname}${window.location.search}`
    const loginUrl = `/login?returnTo=${encodeURIComponent(returnTo)}`
    window.history.replaceState({}, '', loginUrl)
    setPathname('/login')
  }, [accountPage, authLoading, user])

  useEffect(() => {
    if (!isAdminPage) {
      setAdminAllowed(null)
      return undefined
    }
    if (!authLoading && !user) {
      navigate(`/login?returnTo=${encodeURIComponent('/admin')}`)
      return undefined
    }
    if (!user) return undefined
    setAdminAllowed(null)
    let active = true
    authenticatedRequest('/api/admin/me', user)
      .then(() => { if (active) setAdminAllowed(true) })
      .catch(() => { if (active) setAdminAllowed(false) })
    return () => { active = false }
  }, [authLoading, isAdminPage, user])

  useEffect(() => {
    if (pathname !== '/bookings' || !user) return undefined

    let active = true
    setBookingsLoading(true)
    setBookingsError('')
    authenticatedRequest('/api/bookings/me', user)
      .then((data) => {
        if (active && Array.isArray(data)) setBookings(data)
      })
      .catch((error) => {
        if (active) setBookingsError(error.message || 'Không thể tải lịch sử đặt vé.')
      })
      .finally(() => {
        if (active) setBookingsLoading(false)
      })
    return () => { active = false }
  }, [bookingsAttempt, pathname, user])

  useEffect(() => {
    if (pathname !== '/payment-return') return undefined
    const bookingId = new URLSearchParams(window.location.search).get('bookingId')
    if (!bookingId || authLoading) return undefined
    if (!user) {
      navigate(`/login?returnTo=${encodeURIComponent(`${pathname}${window.location.search}`)}`)
      return undefined
    }

    let active = true
    setBookingError('')
    payosVerifiedPaymentRef.current = null
    setPayosLinkVerified(false)
    authenticatedRequest(`/api/bookings/${encodeURIComponent(bookingId)}`, user)
      .then((booking) => {
        if (!active) return
        setSavedBooking(booking)
        setSelectedDate(booking.date)
        setSelectedTime(booking.time)
        setSelectedSeats(booking.seats || [])
        const terminalState = getPayosTerminalState(booking)
        const paymentFailed = ['payment_creation_failed', 'failed', 'amount_mismatch'].includes(booking.paymentStatus)
        setPaymentResult(booking.paymentStatus === 'refund_required'
          ? 'late'
          : ['expired', 'cancelled'].includes(booking.status)
            ? 'expired'
            : booking.status === 'paid' && booking.paymentMode === 'PAYOS' && booking.paymentStatus === 'paid'
              ? 'success'
              : terminalState?.result || (paymentFailed ? 'failed' : 'pending'))
        if (terminalState) {
          setBookingError(terminalState.message)
        } else if (paymentFailed) {
          setBookingError(booking.paymentStatus === 'amount_mismatch'
            ? 'Số tiền giao dịch không khớp đơn hàng. Vé chưa được xác nhận; vui lòng liên hệ rạp.'
            : 'Giao dịch PayOS cần được kiểm tra hoặc khôi phục.')
        }
        setStep(booking.status === 'paid' && booking.paymentMode === 'PAYOS' && booking.paymentStatus === 'paid' ? 4 : 3)
      })
      .catch((error) => {
        if (active) setBookingError(error.message || 'Không thể kiểm tra trạng thái đơn hàng.')
      })
    return () => { active = false }
  }, [authLoading, pathname, user])

  useEffect(() => {
    const qrCode = savedBooking?.payosPayment?.qrCode
    let active = true
    setPayosQrImage('')
    setPayosQrError('')
    if (!qrCode) return () => { active = false }

    QRCode.toDataURL(qrCode, { errorCorrectionLevel: 'M', margin: 1, width: 240 })
      .then((image) => { if (active) setPayosQrImage(image) })
      .catch((error) => {
        if (active) setPayosQrError(error.message || 'Không thể tạo ảnh mã QR.')
      })
    return () => { active = false }
  }, [savedBooking?.payosPayment?.qrCode])

  useEffect(() => {
    if (
      step !== 3
      || !user
      || !savedBookingId
      || bookingStatusPollingPaused
      || !shouldPollBookingStatus
    ) return undefined

    let active = true
    let activePollToken = null
    let pollAbortController = null
    const refreshPaymentStatus = async () => {
      if (bookingStatusPollRef.current) return
      const pollToken = {}
      bookingStatusPollRef.current = pollToken
      activePollToken = pollToken
      pollAbortController = new AbortController()
      try {
        const booking = await authenticatedRequest(
          `/api/bookings/${encodeURIComponent(savedBookingId)}`,
          user,
          { signal: pollAbortController.signal },
        )
        if (!active) return
        bookingStatusPollFailuresRef.current = nextPaymentPollFailureCount(
          bookingStatusPollFailuresRef.current,
          true,
        )
        const verifiedPayment = payosVerifiedPaymentRef.current
        const currentPayment = booking.payosPayment
        const bookingWithVerifiedQr = payosLinkVerified
          && verifiedPayment?.qrCode
          && booking.status === 'pending'
          && booking.paymentStatus === 'pending'
          && currentPayment?.status === 'PENDING'
          && currentPayment.orderCode === verifiedPayment.orderCode
          && currentPayment.paymentLinkId === verifiedPayment.paymentLinkId
          ? {
            ...booking,
            payosPayment: {
              ...currentPayment,
              qrCode: verifiedPayment.qrCode,
              qrCodeType: verifiedPayment.qrCodeType,
            },
          }
          : booking
        setSavedBooking(bookingWithVerifiedQr)
        if (booking.status === 'paid' && booking.paymentMode === 'PAYOS' && booking.paymentStatus === 'paid') {
          setPaymentResult('success')
          setStep(4)
        } else if (getPayosTerminalState(booking)) {
          const terminalState = getPayosTerminalState(booking)
          payosVerifiedPaymentRef.current = null
          setPayosLinkVerified(false)
          setPaymentResult(terminalState.result)
          setBookingError(terminalState.message)
        } else if (booking.paymentStatus === 'refund_required') {
          setPaymentResult('late')
        } else if (isAwaitingPayosWebhook(booking)) {
          setPaymentResult('pending')
          setBookingError('PayOS đã ghi nhận giao dịch; đang chờ webhook xác minh.')
        } else if (['expired', 'cancelled'].includes(booking.status)) {
          setPaymentResult('expired')
        } else if (['payment_creation_failed', 'failed', 'amount_mismatch'].includes(booking.paymentStatus)) {
          setPaymentResult('failed')
          setBookingError(booking.paymentStatus === 'amount_mismatch'
            ? 'Số tiền giao dịch không khớp đơn hàng. Vé chưa được xác nhận; vui lòng liên hệ rạp.'
            : 'Giao dịch PayOS cần được kiểm tra hoặc khôi phục.')
        }
      } catch (error) {
        if (active && error.name !== 'AbortError') {
          bookingStatusPollFailuresRef.current = nextPaymentPollFailureCount(
            bookingStatusPollFailuresRef.current,
          )
          if (bookingStatusPollFailuresRef.current >= MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES) {
            setBookingStatusPollingPaused(true)
            setBookingError(
              'Không thể kiểm tra trạng thái sau nhiều lần thử. Đơn hàng chưa được xác nhận; hãy nhấn “Kiểm tra lại trạng thái”.',
            )
          } else {
            setBookingError(error.message || 'Không thể kiểm tra trạng thái thanh toán. Hệ thống sẽ thử lại.')
          }
        }
      } finally {
        if (bookingStatusPollRef.current === pollToken) bookingStatusPollRef.current = null
        if (activePollToken === pollToken) {
          activePollToken = null
          pollAbortController = null
        }
      }
    }

    refreshPaymentStatus()
    const interval = window.setInterval(refreshPaymentStatus, 4000)
    return () => {
      active = false
      window.clearInterval(interval)
      pollAbortController?.abort()
    }
  }, [
    bookingStatusPollingPaused,
    payosLinkVerified,
    savedBookingId,
    shouldPollBookingStatus,
    step,
    user,
  ])

  useEffect(() => {
    if (
      step !== 3
      || !user
      || !savedBookingId
      || payosRecoveryPollingPaused
      || !shouldPollRecoveryStatus
    ) return undefined

    let active = true
    const refreshPayosStatus = async () => {
      if (paymentRequestRef.current) return
      paymentRequestRef.current = true
      payosVerifiedPaymentRef.current = null
      setPayosLinkVerified(false)
      try {
        const booking = await authenticatedRequest(
          `/api/bookings/${encodeURIComponent(savedBookingId)}/payment/payos`,
          user,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recoverOnly: true }),
          },
        )
        if (!active) return
        payosRecoveryPollFailuresRef.current = nextPaymentPollFailureCount(
          payosRecoveryPollFailuresRef.current,
          true,
        )

        const terminalState = getPayosTerminalState(booking)
        const isVerifiedPendingPayment = booking.status === 'pending'
          && booking.paymentStatus === 'pending'
          && booking.payosPayment?.status === 'PENDING'
          && Boolean(booking.payosPayment.qrCode)
        const safeBooking = isVerifiedPendingPayment
          ? booking
          : {
            ...booking,
            payosPayment: booking.payosPayment
              ? { ...booking.payosPayment, qrCode: null, checkoutUrl: null }
              : booking.payosPayment,
          }
        setSavedBooking(safeBooking)

        if (booking.status === 'paid' && booking.paymentMode === 'PAYOS' && booking.paymentStatus === 'paid') {
          setPaymentResult('success')
          setStep(4)
        } else if (terminalState) {
          setPaymentResult(terminalState.result)
          setBookingError(terminalState.message)
        } else if (isVerifiedPendingPayment) {
          payosVerifiedPaymentRef.current = booking.payosPayment
          setPayosLinkVerified(true)
          setPaymentResult('pending')
          setBookingError('')
        } else {
          setPaymentResult('pending')
          setBookingError(booking.payosPayment?.status === 'PAID'
            ? 'PayOS đã ghi nhận giao dịch; đang chờ webhook xác nhận.'
            : 'Chưa thể xác minh QR hiện tại. Hệ thống sẽ tiếp tục kiểm tra.')
        }
      } catch (error) {
        if (!active) return
        setSavedBooking((current) => current?.id === savedBookingId && current.payosPayment
          ? { ...current, payosPayment: { ...current.payosPayment, qrCode: null, checkoutUrl: null } }
          : current)
        if (error.code === 'BOOKING_EXPIRED' || error.status === 410) {
          setPayosRecoveryPollingPaused(true)
          setPaymentResult('expired')
          setBookingError(error.message || 'Đơn hàng đã hết hạn hoặc đã bị hủy.')
        } else {
          payosRecoveryPollFailuresRef.current = nextPaymentPollFailureCount(
            payosRecoveryPollFailuresRef.current,
          )
          if (payosRecoveryPollFailuresRef.current >= MAX_CONSECUTIVE_PAYMENT_POLL_FAILURES) {
            setPayosRecoveryPollingPaused(true)
            setBookingError(
              'Không thể kiểm tra PayOS sau nhiều lần thử. Trạng thái đơn hàng vẫn được theo dõi; hãy nhấn “Kiểm tra lại trạng thái”.',
            )
          } else {
            setBookingError(error.message || 'Không thể xác minh trạng thái PayOS. Hệ thống sẽ thử lại.')
          }
        }
      } finally {
        paymentRequestRef.current = false
      }
    }

    const interval = window.setInterval(refreshPayosStatus, 30000)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [
    payosRecoveryPollingPaused,
    savedBookingId,
    shouldPollRecoveryStatus,
    step,
    user,
  ])

  const openBooking = (movie) => {
    retryPaymentStatusPolling()
    setSelectedMovie(movie)
    setSelectedSeats([])
    setBookingError('')
    setSavedBooking(null)
    payosVerifiedPaymentRef.current = null
    setPayosLinkVerified(false)
    setPaymentResult('')
    setPaymentMethod(DEMO_PAYMENT_METHODS[0].id)
    navigate(`/booking/${movie.id}`)
    setStep(2)
  }

  const selectBookingDate = (dateValue) => {
    const dateOption = availableDates.find((date) => date.value === dateValue)
    if (!dateOption) return

    setSelectedDate(dateValue)
    setSelectedTime((current) => dateOption.showtimes.includes(current) ? current : dateOption.showtimes[0])
    setSelectedSeats([])
  }

  const selectShowtime = (time) => {
    if (!availableShowtimes.includes(time)) return
    setSelectedTime(time)
    setSelectedSeats([])
  }

  const reloadMovies = () => {
    setMoviesError('')
    if (!movies.length) setMoviesLoading(true)
    setLoadAttempt((attempt) => attempt + 1)
  }

  const openTrailer = (movie, event) => {
    trailerTriggerRef.current = event.currentTarget
    setTrailerMovie(movie)
    setTrailerModalState('open')
  }

  const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  const seatsPerRow = 10
  const occupied = occupiedSeats
  const seatPrice = CURRENT_SEAT_PRICE
  const total = selectedSeats.length * seatPrice
  const savedSeatPrice = getBookingPriceDetails(savedBooking)?.seatPrice ?? null
  const paymentPollingPaused = bookingStatusPollingPaused || payosRecoveryPollingPaused

  const toggleSeat = (seat) => {
    if (occupied.has(seat)) return
    setSelectedSeats((current) =>
      current.includes(seat) ? current.filter((item) => item !== seat) : [...current, seat],
    )
  }

  const submitBooking = async () => {
    if (bookingRequestRef.current || !selectedSeats.length || !activeMovie || !selectedDateOption || !availableShowtimes.includes(selectedTime)) return
    if (!user) {
      navigate(`/login?returnTo=${encodeURIComponent(`/booking/${activeMovie.id}`)}`)
      return
    }

    retryPaymentStatusPolling()
    bookingRequestRef.current = true
    setBookingError('')
    setBookingSending(true)
    try {
      const booking = await authenticatedRequest('/api/bookings', user, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ movieId: activeMovie.id, date: selectedDate, time: selectedTime, seats: selectedSeats }),
      })
      setSavedBooking(booking)
      setPaymentResult('')
      navigate(`/payment-return?bookingId=${encodeURIComponent(booking.id)}`)
      setStep(3)
    } catch (error) {
      setBookingError(error.message || 'Không thể lưu vé lúc này. Vui lòng thử lại.')
      if (error.status === 409) {
        setSelectedSeats([])
        fetch(`/api/seats/${encodeURIComponent(activeMovie.id)}?date=${encodeURIComponent(selectedDate)}&time=${encodeURIComponent(selectedTime)}`)
          .then((response) => response.ok ? response.json() : Promise.reject(new Error('Không thể tải ghế.')))
          .then((data) => setOccupiedSeats(new Set(Array.isArray(data.occupied) ? data.occupied : [])))
          .catch((refreshError) => setBookingError(`${error.message} ${refreshError.message}`))
      }
    } finally {
      bookingRequestRef.current = false
      setBookingSending(false)
    }
  }

  const copyPayosDetail = async (field, value) => {
    if (!navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(String(value))
      setCopiedPayosField(field)
    } catch {
      setCopiedPayosField('')
    }
  }

  const createPayOSPayment = async () => {
    if (paymentRequestRef.current || !savedBooking?.id || savedBooking.paymentMode !== 'PAYOS') return
    retryPaymentStatusPolling()
    paymentRequestRef.current = true
    payosVerifiedPaymentRef.current = null
    setPayosLinkVerified(false)
    setBookingError('')
    setPaymentResult('processing')
    setPaymentSending(true)
    try {
      const booking = await authenticatedRequest(`/api/bookings/${encodeURIComponent(savedBooking.id)}/payment/payos`, user, {
        method: 'POST',
      })
      setSavedBooking(booking)
      const verifiedPendingPayment = booking.payosPayment?.status === 'PENDING'
        && Boolean(booking.payosPayment.qrCode)
        ? booking.payosPayment
        : null
      payosVerifiedPaymentRef.current = verifiedPendingPayment
      setPayosLinkVerified(Boolean(verifiedPendingPayment))
      if (booking.status === 'paid' && booking.paymentMode === 'PAYOS' && booking.paymentStatus === 'paid') {
        setPaymentResult('success')
        setStep(4)
      } else if (getPayosTerminalState(booking)) {
        const terminalState = getPayosTerminalState(booking)
        setPaymentResult(terminalState.result)
        setBookingError(terminalState.message)
      } else if (['payment_creation_failed', 'failed', 'amount_mismatch'].includes(booking.paymentStatus)) {
        setPaymentResult('failed')
        setBookingError(booking.paymentStatus === 'amount_mismatch'
          ? 'Số tiền giao dịch không khớp đơn hàng. Vé chưa được xác nhận; vui lòng liên hệ rạp.'
          : 'Không thể tạo hoặc hoàn tất giao dịch PayOS.')
      } else {
        setPaymentResult(booking.paymentStatus === 'creating' ? 'processing' : 'pending')
      }
    } catch (error) {
      setBookingError(error.message || 'Không thể tạo mã thanh toán PayOS.')
      setPaymentResult(error.code === 'BOOKING_EXPIRED' || error.status === 410
        ? 'expired'
        : error.code === 'SEAT_UNAVAILABLE'
          ? 'unavailable'
          : 'failed')
      try {
        const booking = await authenticatedRequest(`/api/bookings/${encodeURIComponent(savedBooking.id)}`, user)
        setSavedBooking(booking)
        const terminalState = getPayosTerminalState(booking)
        if (terminalState) {
          payosVerifiedPaymentRef.current = null
          setPayosLinkVerified(false)
          setPaymentResult(terminalState.result)
          setBookingError(terminalState.message)
        }
      } catch (statusError) {
        setBookingError(`${error.message || 'Không thể tạo mã thanh toán PayOS.'} ${statusError.message || ''}`.trim())
      }
    } finally {
      paymentRequestRef.current = false
      setPaymentSending(false)
    }
  }

  const confirmDemoPayment = async (outcome = 'success') => {
    if (paymentRequestRef.current || !savedBooking?.id || savedBooking.paymentMode !== 'DEMO') return
    paymentRequestRef.current = true
    setBookingError('')
    setPaymentResult('processing')
    setPaymentSending(true)
    try {
      const payment = await authenticatedRequest(`/api/bookings/${encodeURIComponent(savedBooking.id)}/payment/demo`, user, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome, method: paymentMethod }),
      })
      setSavedBooking(payment)
      if (payment.status === 'paid') {
        setPaymentResult('success')
        setStep(4)
      } else {
        setPaymentResult('failed')
        setBookingError('Thanh toán DEMO thất bại. Bạn có thể thử lại bằng phương thức này hoặc chọn phương thức khác.')
      }
    } catch (error) {
      setBookingError(error.message || 'Không thể xử lý thanh toán demo.')
      setPaymentResult(error.code === 'BOOKING_EXPIRED' || error.status === 410
        ? 'expired'
        : error.code === 'SEAT_UNAVAILABLE' || error.status === 409
          ? 'unavailable'
          : 'failed')
    } finally {
      paymentRequestRef.current = false
      setPaymentSending(false)
    }
  }

  const returnToSeats = async () => {
    if (!savedBooking || paymentRequestRef.current) return
    paymentRequestRef.current = true
    setPaymentSending(true)
    try {
      await authenticatedRequest(`/api/bookings/${encodeURIComponent(savedBooking.id)}`, user, { method: 'DELETE' })
    } catch (error) {
      setBookingError(error.message || 'Không thể hủy đơn hàng để chọn lại ghế.')
      return
    } finally {
      paymentRequestRef.current = false
      setPaymentSending(false)
    }

    setSavedBooking(null)
    payosVerifiedPaymentRef.current = null
    setPayosLinkVerified(false)
    setSelectedSeats([])
    setBookingError('')
    setPaymentResult('')
    navigate(`/booking/${savedBooking.movieId}`)
    setStep(2)
    fetch(`/api/seats/${encodeURIComponent(savedBooking.movieId)}?date=${encodeURIComponent(savedBooking.date)}&time=${encodeURIComponent(savedBooking.time)}`)
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Không thể tải ghế.')))
      .then((data) => setOccupiedSeats(new Set(Array.isArray(data.occupied) ? data.occupied : [])))
      .catch((error) => setBookingError(`Không thể làm mới sơ đồ ghế: ${error.message}`))
  }

  const completeSignIn = () => {
    const returnTo = new URLSearchParams(window.location.search).get('returnTo')
    const safeReturnTo = returnTo?.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/profile'
    navigate(safeReturnTo)
  }

  const handleSignOut = async () => {
    setAccountError('')
    try {
      await signOut()
      setAccountOpen(false)
      navigate('/')
    } catch {
      setAccountError('Không thể đăng xuất lúc này. Vui lòng thử lại.')
    }
  }

  return (
    <main className={`app${isHome ? ' home-theme' : ''}${isAuthPage ? ' auth-theme' : ''}`}>
      <header className={`topbar${isHome ? ' home-topbar' : ''}`}>
        <button className="brand" onClick={() => navigate('/')} aria-label="Trang chủ">
          <span className="brand-mark">C</span>
          <span>CINEPULSE</span>
        </button>
        <nav className={mobileMenuOpen ? 'open' : ''} aria-label="Điều hướng chính">
          <button className={isHome ? 'nav-active' : ''} onClick={() => navigate('/')}>Trang chủ</button>
          <button onClick={() => scrollToHomeSection('home-now-showing')}>Phim đang chiếu</button>
          <button onClick={() => scrollToHomeSection('home-upcoming')}>Phim sắp chiếu</button>
          <button onClick={() => scrollToHomeSection('home-schedule')}>Lịch chiếu</button>
          <button onClick={() => scrollToHomeSection('home-contact')}>Liên hệ</button>
          <button className="mobile-account" onClick={() => { setMobileMenuOpen(false); setAccountOpen((open) => !open) }}>
            {user ? 'Tài khoản' : 'Đăng nhập / Đăng ký'}
          </button>
        </nav>
        <div className="top-actions">
          {!isHome && <button className="location" type="button" onClick={() => setAccountOpen(false)}><Icon name="pin" size={17} /><span>TP. Hồ Chí Minh</span></button>}
          <label className="search"><Icon name="search" size={18} /><input value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') navigate('/movies') }} placeholder="Tìm phim" aria-label="Tìm phim" /></label>
          <button className="login-button" type="button" aria-expanded={accountOpen} onClick={() => setAccountOpen((open) => !open)}>
            {user ? (user.displayName || 'Tài khoản') : 'Đăng nhập'}
          </button>
          <button className="menu-button" type="button" aria-expanded={mobileMenuOpen} aria-label={mobileMenuOpen ? 'Đóng menu' : 'Mở menu'} onClick={() => setMobileMenuOpen((open) => !open)}>
            <span /><span /><span />
          </button>
        </div>
        {accountOpen && (
          <div className="account-menu" role="dialog" aria-label="Tài khoản">
            {authLoading ? <p role="status">Đang kiểm tra tài khoản…</p> : user ? (
              <>
                <strong>{user.displayName || 'Tài khoản CINEPULSE'}</strong>
                <p>{user.email}</p>
                <button type="button" onClick={() => { setAccountOpen(false); navigate('/profile') }}>Hồ sơ cá nhân</button>
                <button type="button" onClick={() => { setAccountOpen(false); navigate('/bookings') }}>Lịch sử đặt vé</button>
                {adminAllowed && <button type="button" onClick={() => { setAccountOpen(false); navigate('/admin') }}>Trang quản trị</button>}
                <button type="button" onClick={handleSignOut}>Đăng xuất</button>
                {accountError && <p className="account-error" role="alert">{accountError}</p>}
              </>
            ) : (
              <>
                <strong>Tài khoản CINEPULSE</strong>
                <p>Đăng nhập để quản lý hồ sơ và vé đã đặt.</p>
                <button type="button" onClick={() => { setAccountOpen(false); navigate('/login') }}>Đăng nhập</button>
                <button type="button" onClick={() => { setAccountOpen(false); navigate('/register') }}>Tạo tài khoản</button>
              </>
            )}
          </div>
        )}
      </header>

      {isAuthPage && (
        <AuthPage
          mode={pathname.slice(1)}
          onNavigate={navigate}
          onSuccess={completeSignIn}
        />
      )}

      {accountPage && (authLoading || !user ? (
        <div className="page-state" role="status">Đang kiểm tra tài khoản…</div>
      ) : (
        <AccountPage
          page={accountPage}
          bookings={bookings}
          loading={bookingsLoading}
          error={bookingsError}
          onRetry={() => setBookingsAttempt((attempt) => attempt + 1)}
          onSignOut={handleSignOut}
          onNavigate={navigate}
        />
      ))}

      {pathname === '/payment-return' && !savedBooking && (
        <div className={`page-state${bookingError ? ' error-state' : ''}`} role={bookingError ? 'alert' : 'status'}>
          {bookingError || 'Đang kiểm tra trạng thái thanh toán PayOS…'}
          {bookingError && <button type="button" onClick={() => window.location.reload()}>Thử lại</button>}
        </div>
      )}

      {isAdminPage && (
        authLoading || !user ? (
          <div className="page-state" role="status">Đang kiểm tra quyền quản trị…</div>
        ) : adminAllowed === null ? (
          <div className="page-state" role="status">Đang kiểm tra quyền quản trị…</div>
        ) : adminAllowed ? (
          <AdminPage user={user} onNavigate={navigate} />
        ) : (
          <div className="page-state error-state" role="alert">
            <strong>Không có quyền truy cập trang quản trị</strong>
            <span>Tài khoản của bạn không thuộc danh sách Admin.</span>
            <button type="button" onClick={() => navigate('/')}>Về trang chủ</button>
          </div>
        )
      )}

      {isMovieList && (
        <section className="catalog-page">
          <div className="catalog-heading">
            <div>
              <span className="eyebrow red">CINEPULSE</span>
              <h1>Danh sách phim</h1>
              <p>Tìm kiếm và lọc theo danh mục từ dữ liệu phim hiện có.</p>
            </div>
          </div>
          <div className="catalog-filters">
            <label>
              <span>Thể loại</span>
              <select value={genreFilter} onChange={(event) => setGenreFilter(event.target.value)}>
                <option value="all">Tất cả thể loại</option>
                {genres.map((genre) => <option key={genre} value={genre}>{genre}</option>)}
              </select>
            </label>
            <label>
              <span>Tình trạng</span>
              <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                <option value="all">Tất cả phim</option>
                <option value="now_showing">Đang chiếu</option>
                <option value="upcoming">Sắp chiếu</option>
              </select>
            </label>
            <span className="catalog-count">{filteredMovies.length} phim</span>
          </div>
          {moviesLoading ? (
            <div className="page-state" role="status">Đang tải danh sách phim…</div>
          ) : moviesError ? (
            <div className="page-state error-state" role="alert">
              <strong>Không tải được dữ liệu phim</strong>
              <span>{moviesError}</span>
              <button type="button" onClick={reloadMovies}>Thử lại</button>
            </div>
          ) : filteredMovies.length ? (
            <div className="movie-grid catalog-grid">
              <MovieCards movies={filteredMovies} onDetail={(movie) => navigate(`/movies/${movie.id}`)} onBook={openBooking} />
            </div>
          ) : (
            <div className="empty-state">
              <strong>Không có phim khớp với bộ lọc</strong>
              <button type="button" onClick={() => { setSearch(''); setGenreFilter('all'); setStatusFilter('all') }}>Xóa bộ lọc</button>
            </div>
          )}
        </section>
      )}

      {detailMatch && (
        moviesLoading ? (
          <div className="page-state" role="status">Đang tải thông tin phim…</div>
        ) : moviesError ? (
          <div className="page-state error-state" role="alert"><strong>Không tải được thông tin phim</strong><span>{moviesError}</span><button type="button" onClick={reloadMovies}>Thử lại</button></div>
        ) : detailMovie ? (
          <section className="movie-detail-page">
            <button className="back" type="button" onClick={() => navigate('/movies')}>← Danh sách phim</button>
            <div className="movie-detail-layout">
              <div className="movie-detail-poster">
                {detailMovie.posterUrl
                  ? <img src={detailMovie.posterUrl} alt={`Poster ${detailMovie.title}`} />
                  : <div className="poster-placeholder"><span>Poster chưa cập nhật</span></div>}
              </div>
              <div className="movie-detail-copy">
                <span className="eyebrow red">{getStatusLabel(detailMovie.status)}</span>
                <h1>{detailMovie.title}</h1>
                <p className="detail-meta">
                  {[formatValue(getGenres(detailMovie)), formatRuntime(detailMovie.runtimeMinutes), formatValue(detailMovie.ageRating)].join(' · ')}
                </p>
                <p className="detail-description">{formatValue(detailMovie.synopsis)}</p>
                <dl className="detail-facts">
                  <div><dt>Tên gốc</dt><dd>{formatValue(detailMovie.originalTitle)}</dd></div>
                  <div><dt>Thể loại</dt><dd>{formatValue(getGenres(detailMovie))}</dd></div>
                  <div><dt>Thời lượng</dt><dd>{formatRuntime(detailMovie.runtimeMinutes)}</dd></div>
                  <div><dt>Phân loại</dt><dd>{formatValue(detailMovie.ageRating)}</dd></div>
                  <div><dt>Đánh giá</dt><dd>{detailMovie.rating === null ? 'Chưa cập nhật' : `${detailMovie.rating}/10`}</dd></div>
                  <div><dt>Đạo diễn</dt><dd>{formatValue(detailMovie.director)}</dd></div>
                  <div><dt>Diễn viên</dt><dd>{formatValue(detailMovie.cast)}</dd></div>
                  <div><dt>Khởi chiếu</dt><dd>{formatReleaseDate(detailMovie.releaseDate)}</dd></div>
                  <div><dt>Quốc gia</dt><dd>{formatValue(detailMovie.country)}</dd></div>
                </dl>
                <button className="primary" type="button" onClick={() => openBooking(detailMovie)}>Đặt vé <Icon name="arrow" /></button>
              </div>
            </div>
            <section className="trailer-section">
              <h2>Trailer</h2>
              {detailHasTrailer ? (
                <button className="secondary trailer-open-button" type="button" onClick={(event) => openTrailer(detailMovie, event)}>
                  Xem trailer
                </button>
              ) : (
                <p>Chưa có nguồn trailer phù hợp.</p>
              )}
            </section>
          </section>
        ) : (
          <div className="page-state"><strong>Không tìm thấy phim</strong><button type="button" onClick={() => navigate('/movies')}>Về danh sách phim</button></div>
        )
      )}

      {isHome && step === 1 && (
        moviesLoading ? (
          <div className="page-state" role="status">Đang tải phim…</div>
        ) : moviesError ? (
          <div className="page-state error-state" role="alert"><strong>Không tải được dữ liệu phim</strong><span>{moviesError}</span><button type="button" onClick={reloadMovies}>Thử lại</button></div>
        ) : activeMovie ? (
          <>
            <div className="home-page">
              <section
                className="home-hero"
                style={{ '--home-hero-art': `url("${activeMovie.backdropUrl || activeMovie.posterUrl}")` }}
                aria-labelledby="home-hero-title"
              >
                <div className="home-hero-copy">
                  <div className="home-hero-kicker"><span className="home-feature-mark" />Phim nổi bật <span>{getStatusLabel(activeMovie.status)}</span></div>
                  <h1 id="home-hero-title">{activeMovie.title}</h1>
                  <p>{activeMovie.synopsis || 'Nội dung phim đang được cập nhật.'}</p>
                  <div className="home-hero-meta">
                    <span>{formatValue(getGenres(activeMovie))}</span>
                    <span>{formatRuntime(activeMovie.runtimeMinutes)}</span>
                    <span>{formatValue(activeMovie.ageRating)}</span>
                  </div>
                  <div className="home-hero-actions">
                    <button className="home-primary" type="button" onClick={() => openBooking(activeMovie)}>Đặt vé <Icon name="arrow" size={18} /></button>
                    {(activeTrailerSources?.videoUrl || activeTrailerSources?.youtubeVideoId)
                      ? <button className="home-trailer-button" type="button" onClick={(event) => openTrailer(activeMovie, event)}><span className="home-play-mark" />Xem trailer</button>
                      : <button className="home-trailer-button" type="button" onClick={() => navigate(`/movies/${activeMovie.id}`)}>Chi tiết phim</button>}
                  </div>
                </div>
                <button className="home-hero-poster" type="button" onClick={() => navigate(`/movies/${activeMovie.id}`)} aria-label={`Xem chi tiết ${activeMovie.title}`}>
                  <img src={activeMovie.posterUrl} alt={`Poster ${activeMovie.title}`} fetchPriority="high" />
                </button>
              </section>

              <section className="home-schedule" id="home-schedule" aria-labelledby="home-schedule-title">
                <div className="home-section-heading">
                  <div><span className="home-section-kicker">Chọn ngày và suất chiếu</span><h2 id="home-schedule-title">Lịch chiếu</h2></div>
                  <p>{activeMovie.title}</p>
                </div>
                {homeScheduleLoading ? (
                  <div className="home-inline-state" role="status">Đang tải lịch chiếu…</div>
                ) : homeScheduleError ? (
                  <div className="home-inline-state home-inline-error" role="alert">{homeScheduleError}</div>
                ) : homeScheduleDates.length ? (
                  <>
                    <div className="home-date-strip" role="group" aria-label="Ngày chiếu">
                      {homeScheduleDates.slice(0, 7).map((date) => {
                        const details = getBookingDateDetails(date.value)
                        return (
                          <button
                            className={selectedHomeScheduleDate?.value === date.value ? 'selected' : ''}
                            type="button"
                            key={date.value}
                            aria-pressed={selectedHomeScheduleDate?.value === date.value}
                            onClick={() => {
                              setHomeScheduleDate(date.value)
                              setSelectedDate(date.value)
                              if (date.showtimes?.length) setSelectedTime(date.showtimes[0])
                            }}
                          >
                            <span>{date.value === todayDate ? 'Hôm nay' : details.weekday}</span>
                            <strong>{details.day}</strong>
                            <small>{date.value.slice(5, 7)}/{date.value.slice(0, 4)}</small>
                          </button>
                        )
                      })}
                    </div>
                    <div className="home-time-row">
                      <span>{selectedHomeScheduleDate ? getBookingDateDetails(selectedHomeScheduleDate.value).weekday : 'Suất chiếu'}</span>
                      <div>
                        {(selectedHomeScheduleDate?.showtimes || []).map((time) => (
                          <button
                            type="button"
                            key={time}
                            onClick={() => {
                              setSelectedDate(selectedHomeScheduleDate.value)
                              setSelectedTime(time)
                              openBooking(activeMovie)
                            }}
                          >
                            {time}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="home-inline-state">Chưa có lịch chiếu cho phim này.</div>
                )}
              </section>

              <section className="home-section" id="home-now-showing" aria-labelledby="home-now-title">
                <div className="home-section-heading">
                  <div><span className="home-section-kicker">Đang chiếu tại rạp</span><h2 id="home-now-title">Phim đang chiếu</h2></div>
                  <button className="home-view-all" type="button" onClick={() => { setStatusFilter('now_showing'); navigate('/movies') }}>Xem tất cả <Icon name="arrow" size={16} /></button>
                </div>
                {nowShowingMovies.length ? (
                  <div className="home-movie-grid">
                    {nowShowingMovies.slice(0, 8).map((movie) => <HomeMovieCard key={movie.id} movie={movie} onDetail={(item) => navigate(`/movies/${item.id}`)} onBook={openBooking} onTrailer={openTrailer} />)}
                  </div>
                ) : <div className="home-inline-state">Không tìm thấy phim đang chiếu phù hợp.</div>}
              </section>

              <section className="home-section" id="home-upcoming" aria-labelledby="home-upcoming-title">
                <div className="home-section-heading">
                  <div><span className="home-section-kicker">Sắp có tại rạp</span><h2 id="home-upcoming-title">Phim sắp chiếu</h2></div>
                  <button className="home-view-all" type="button" onClick={() => { setStatusFilter('upcoming'); navigate('/movies') }}>Xem tất cả <Icon name="arrow" size={16} /></button>
                </div>
                {upcomingMovies.length ? (
                  <div className="home-movie-grid">
                    {upcomingMovies.slice(0, 8).map((movie) => <HomeMovieCard key={movie.id} movie={movie} onDetail={(item) => navigate(`/movies/${item.id}`)} onBook={openBooking} onTrailer={openTrailer} />)}
                  </div>
                ) : <div className="home-inline-state">Không tìm thấy phim sắp chiếu phù hợp.</div>}
              </section>

              {familyMovies.length > 0 && (
                <section className="home-section home-family-section" aria-labelledby="home-family-title">
                  <div className="home-section-heading">
                    <div><span className="home-section-kicker">Dành cho cả nhà</span><h2 id="home-family-title">Phim gia đình</h2></div>
                    <button className="home-view-all" type="button" onClick={() => { setGenreFilter('Gia đình'); setStatusFilter('all'); navigate('/movies') }}>Xem phim gia đình <Icon name="arrow" size={16} /></button>
                  </div>
                  <div className="home-movie-grid">
                    {familyMovies.slice(0, 5).map((movie) => <HomeMovieCard key={movie.id} movie={movie} onDetail={(item) => navigate(`/movies/${item.id}`)} onBook={openBooking} onTrailer={openTrailer} />)}
                  </div>
                </section>
              )}

              <section className="home-genres" aria-labelledby="home-genres-title">
                <div className="home-section-heading">
                  <div><span className="home-section-kicker">Tìm theo sở thích</span><h2 id="home-genres-title">Thể loại phim</h2></div>
                </div>
                <div className="home-genre-grid">
                  {genres.map((genre) => {
                    const count = movies.filter((movie) => getGenres(movie).includes(genre)).length
                    return (
                      <button type="button" key={genre} onClick={() => { setGenreFilter(genre); setStatusFilter('all'); navigate('/movies') }}>
                        <span className="home-genre-mark" />
                        <span><strong>{genre}</strong><small>{count} phim</small></span>
                        <Icon name="arrow" size={16} />
                      </button>
                    )
                  })}
                </div>
              </section>
            </div>

            <footer className="footer home-footer" id="home-contact">
              <div className="footer-brand">
                <div className="brand footer-logo"><span className="brand-mark">C</span><span>CINEPULSE</span></div>
                <p>Khám phá phim đang chiếu và chọn chỗ ngồi cho buổi xem tiếp theo.</p>
              </div>
              <div><strong>Khám phá</strong><button onClick={() => scrollToHomeSection('home-now-showing')}>Phim đang chiếu</button><button onClick={() => scrollToHomeSection('home-upcoming')}>Phim sắp chiếu</button><button onClick={() => scrollToHomeSection('home-schedule')}>Lịch chiếu</button></div>
              <div><strong>Hỗ trợ</strong><span>Thông tin liên hệ chưa được cấu hình.</span><span>Thanh toán QR PayOS / DEMO</span></div>
              <div><strong>CINEPULSE</strong><span>Không thu tiền thật</span></div>
            </footer>
          </>
        ) : (
          <div className="page-state"><strong>Chưa có phim trong danh mục</strong><button type="button" onClick={() => navigate('/movies')}>Mở danh sách phim</button></div>
        )
      )}

      {isBookingPage && activeMovie && !isConfirmationPage && (
        <section className="booking-page">
          <div className="booking-main">
            <button className="back" onClick={() => navigate(`/movies/${activeMovie.id}`)}>← Quay lại</button>
            <div className="booking-title"><span className="eyebrow red">CHỌN SUẤT CHIẾU</span><h2>{activeMovie.title}</h2></div>
            <div className="showtime-row">
              {bookingDates.map((date) => {
                const isAvailable = date.value >= todayDate && date.showtimes.length > 0
                return (
                  <button
                    key={date.value}
                    className={selectedDate === date.value ? 'date-active' : ''}
                    type="button"
                    disabled={!isAvailable}
                    aria-pressed={selectedDate === date.value}
                    onClick={() => selectBookingDate(date.value)}
                  >
                    <b>{date.day}</b><span>{date.weekday}</span>
                  </button>
                )
              })}
              <div className={`calendar-control${availableDates.length ? '' : ' is-disabled'}`}>
                <Icon name="calendar" />
                <input
                  className="calendar-input"
                  type="date"
                  aria-label="Chọn ngày chiếu"
                  value={selectedDate}
                  min={availableDates[0]?.value}
                  max={availableDates[availableDates.length - 1]?.value}
                  disabled={!availableDates.length}
                  tabIndex={-1}
                  onChange={(event) => selectBookingDate(event.target.value)}
                />
              </div>
            </div>
            {availableShowtimes.length ? (
              <div className="times">
                {availableShowtimes.map((time) => (
                  <button
                    className={selectedTime === time ? 'active' : ''}
                    type="button"
                    key={time}
                    aria-pressed={selectedTime === time}
                    onClick={() => selectShowtime(time)}
                  >
                    {time}
                  </button>
                ))}
              </div>
            ) : (
              <div className="showtime-empty" role="status">Không có suất chiếu khả dụng trong ngày này.</div>
            )}

            <div className="cinema">
              <div className="seat-map-heading">
                <strong>Sơ đồ ghế</strong>
                <span>Mã ghế gồm dãy + số (ví dụ A1) · {rows.length} dãy · {rows.length * seatsPerRow} ghế</span>
              </div>
              <div className="screen">MÀN HÌNH</div>
              <div className="seat-map">
                {rows.map((row) => (
                  <div className="seat-row" key={row}>
                    <span>{row}</span>
                    {Array.from({ length: seatsPerRow }, (_, index) => {
                      const seat = `${row}${index + 1}`
                      return (
                        <button
                          key={seat}
                          type="button"
                          className={`seat ${occupied.has(seat) ? 'occupied' : ''} ${selectedSeats.includes(seat) ? 'chosen' : ''}`}
                          onClick={() => toggleSeat(seat)}
                          aria-label={`Ghế ${seat}`}
                          aria-pressed={selectedSeats.includes(seat)}
                          title={`Ghế ${seat}`}
                        >
                          {seat}
                        </button>
                      )
                    })}
                    <span>{row}</span>
                  </div>
                ))}
              </div>
              <div className="legend"><span><i className="available" />Trống</span><span><i className="selected-dot" />Đang chọn</span><span><i className="occupied-dot" />Đã đặt</span></div>
            </div>
          </div>

          <aside className="ticket-panel">
            {activeMovie.posterUrl
              ? <img src={activeMovie.posterUrl} alt={`Poster ${activeMovie.title}`} />
              : <div className="ticket-poster-placeholder">Poster chưa cập nhật</div>}
            <div className="ticket-info"><span className="eyebrow">VÉ CỦA BẠN</span><h3>{activeMovie.title}</h3><p>{formatValue(activeMovie.ageRating)} · {formatValue(getGenres(activeMovie))}</p></div>
            <div className="ticket-details">
              <div><span>CINEPULSE Landmark</span><b>Rạp 5</b></div>
              <div><span>Thời gian</span><b>{formatBookingDate(selectedDate)} · {selectedTime}</b></div>
              <div><span>Ghế</span><b>{selectedSeats.length ? selectedSeats.join(', ') : 'Chưa chọn'}</b></div>
            </div>
            <div className="total"><span>Tạm tính</span><strong>{total.toLocaleString('vi-VN')}đ</strong></div>
            {bookingError && <p className="booking-error" role="alert">{bookingError}</p>}
            <button className="checkout" disabled={!selectedSeats.length || !selectedDateOption || !availableShowtimes.includes(selectedTime) || bookingSending} onClick={submitBooking}>
              {bookingSending ? 'Đang lưu vé…' : user ? 'Tiếp tục thanh toán' : 'Đăng nhập để tiếp tục'}
            </button>
          </aside>
        </section>
      )}

      {isBookingPage && !activeMovie && !moviesLoading && (
        <div className="page-state"><strong>Không tìm thấy phim cần đặt vé</strong><button type="button" onClick={() => navigate('/movies')}>Về danh sách phim</button></div>
      )}

      {isBookingPage && !activeMovie && moviesLoading && (
        <div className="page-state" role="status">Đang tải thông tin phim…</div>
      )}

      {isPaymentPage && savedBooking && (
        <section className="success-page">
          <div className="payment-layout">
            <section className="payment-order">
              <span className="eyebrow red">THÔNG TIN ĐƠN HÀNG</span>
              <div className="payment-movie">
                {savedBooking.posterUrl
                  ? <img src={savedBooking.posterUrl} alt={`Poster ${savedBooking.movieTitle}`} />
                  : <div className="payment-poster-placeholder">Chưa có poster</div>}
                <div>
                  <h2>{savedBooking.movieTitle}</h2>
                  <p>{savedBooking.cinemaName || 'CINEPULSE Landmark'} · {savedBooking.roomName || 'Rạp 5'}</p>
                  <p>{formatBookingDate(savedBooking.date)} · {savedBooking.time}</p>
                </div>
              </div>
              <div className="payment-seats">
                <div className="payment-section-title"><strong>Ghế đã chọn</strong><span>{savedBooking.seats.length} ghế</span></div>
                {savedBooking.seats.map((seat) => (
                  <div className="payment-seat-row" key={seat}>
                    <span>Ghế {seat}</span>
                    <strong>{savedSeatPrice === null ? 'Chưa xác định' : `${savedSeatPrice.toLocaleString('vi-VN')}đ`}</strong>
                  </div>
                ))}
              </div>
              <div className="payment-total">
                <span>Tổng thanh toán</span>
                <strong>{Number(savedBooking.total || 0).toLocaleString('vi-VN')}đ</strong>
              </div>
              <p className="payment-expiry-note">Ghế của bạn được giữ trong 15 phút. Vui lòng hoàn tất đặt vé trong thời gian này nhé!</p>
            </section>

            <section className="payment-methods">
              {savedBooking.paymentMode === 'PAYOS' ? (
                <>
                  <h2 className="payos-payment-title">THANH TOÁN VÉ XEM PHIM</h2>
                  <p className="payos-payment-intro">Vui lòng quét mã QR bằng ứng dụng ngân hàng để hoàn tất thanh toán. Đơn hàng sẽ được xác nhận tự động sau khi thanh toán thành công.</p>
                  {payosLinkVerified
                    && savedBooking.payosPayment?.qrCode
                    && !['expired', 'cancelled', 'unavailable', 'late'].includes(paymentResult)
                    && !['CANCELLED', 'EXPIRED', 'FAILED', 'PAID'].includes(savedBooking.payosPayment.status) ? (
                    <div className="payos-qr-panel">
                      <div className="payos-qr-stage">
                        <span className="payos-qr-label">QUÉT QR ĐỂ THANH TOÁN</span>
                        {payosQrImage
                          ? <img className="payos-qr-image" src={payosQrImage} alt={savedBooking.payosPayment.qrCodeType === 'checkout_url' ? 'Mã QR mở trang thanh toán PayOS' : 'Mã QR chuyển khoản PayOS'} />
                          : payosQrError
                            ? <p className="payment-status failed" role="alert">{payosQrError}</p>
                            : <p className="payment-status processing" role="status">Đang tạo mã QR…</p>}
                      </div>
                      <div className="payos-amount">
                        <span>Số tiền thanh toán</span>
                        <strong>{Number(savedBooking.payosPayment.amount).toLocaleString('vi-VN')}đ</strong>
                      </div>
                      <dl className="payos-payment-details">
                        {savedBooking.payosPayment.accountName && <div><dt>Chủ tài khoản</dt><dd>{savedBooking.payosPayment.accountName}</dd></div>}
                        {savedBooking.payosPayment.bin && <div><dt>Mã ngân hàng</dt><dd>{savedBooking.payosPayment.bin}</dd></div>}
                        {savedBooking.payosPayment.accountNumber && (
                          <div>
                            <dt>Số tài khoản</dt>
                            <dd>
                              <span>{savedBooking.payosPayment.accountNumber}</span>
                              <button className="payos-copy-button" type="button" onClick={() => copyPayosDetail('accountNumber', savedBooking.payosPayment.accountNumber)} aria-label="Sao chép số tài khoản">
                                <Icon name={copiedPayosField === 'accountNumber' ? 'check' : 'copy'} size={15} />
                                {copiedPayosField === 'accountNumber' ? 'Đã sao chép' : 'Sao chép'}
                              </button>
                            </dd>
                          </div>
                        )}
                        <div>
                          <dt>Nội dung chuyển khoản</dt>
                          <dd>
                            <span>{savedBooking.payosPayment.description}</span>
                            <button className="payos-copy-button" type="button" onClick={() => copyPayosDetail('description', savedBooking.payosPayment.description)} aria-label="Sao chép nội dung chuyển khoản">
                              <Icon name={copiedPayosField === 'description' ? 'check' : 'copy'} size={15} />
                              {copiedPayosField === 'description' ? 'Đã sao chép' : 'Sao chép'}
                            </button>
                          </dd>
                        </div>
                        <div>
                          <dt>Mã đơn PayOS</dt>
                          <dd>
                            <span>{savedBooking.payosPayment.orderCode}</span>
                            <button className="payos-copy-button" type="button" onClick={() => copyPayosDetail('orderCode', savedBooking.payosPayment.orderCode)} aria-label="Sao chép mã đơn PayOS">
                              <Icon name={copiedPayosField === 'orderCode' ? 'check' : 'copy'} size={15} />
                              {copiedPayosField === 'orderCode' ? 'Đã sao chép' : 'Sao chép'}
                            </button>
                          </dd>
                        </div>
                      </dl>
                      {savedBooking.payosPayment.checkoutUrl && (
                        <a className="payos-checkout-link" href={savedBooking.payosPayment.checkoutUrl} target="_blank" rel="noreferrer">
                          Mở trang thanh toán PayOS
                        </a>
                      )}
                    </div>
                  ) : (
                    <button className="primary payment-submit" type="button" disabled={paymentSending || ['expired', 'cancelled', 'unavailable'].includes(paymentResult) || ['CANCELLED', 'EXPIRED', 'PAID'].includes(savedBooking.payosPayment?.status)} onClick={createPayOSPayment}>
                      {paymentSending ? 'Đang kiểm tra PayOS…' : savedBooking.payosPayment ? 'Kiểm tra / khôi phục QR' : 'Tạo mã QR thanh toán'}
                    </button>
                  )}
                  {paymentResult === 'processing' && (
                    <p className="payos-state pending" role="status"><Icon name="clock" size={17} />Đang khởi tạo giao dịch…</p>
                  )}
                  {paymentResult === 'pending' && (
                    <p className="payos-state pending" role="status">
                      <Icon name="clock" size={17} />
                      {isAwaitingPayosWebhook(savedBooking)
                        ? 'PayOS đã ghi nhận giao dịch; đang chờ webhook xác minh.'
                        : 'Chúng tôi đang xác nhận thanh toán của bạn. Vui lòng chờ nhé!'}
                    </p>
                  )}
                  {paymentResult === 'success' && (
                    <p className="payos-state success" role="status"><Icon name="check" size={17} />Thanh toán thành công</p>
                  )}
                  {paymentResult === 'failed' && bookingError && <p className="payment-status failed" role="alert">{bookingError}</p>}
                  {paymentResult === 'late' && <p className="payment-status failed" role="alert">PayOS đã nhận khoản tiền sau khi đơn hàng không còn hợp lệ. Vé chưa được xác nhận; vui lòng liên hệ rạp để được hỗ trợ hoàn tiền.</p>}
                  {paymentResult === 'expired' && (
                    <div className="payment-status failed" role="alert"><strong>Đơn hàng đã hết hạn</strong><p>{bookingError || 'Thời gian giữ ghế 15 phút đã kết thúc.'}</p><button className="secondary" type="button" onClick={returnToSeats}>Chọn lại ghế</button></div>
                  )}
                  {paymentResult === 'cancelled' && (
                    <div className="payment-status failed" role="alert"><strong>Payment link đã bị hủy</strong><p>{bookingError}</p><button className="secondary" type="button" onClick={returnToSeats}>Quay lại chọn ghế</button></div>
                  )}
                  {paymentPollingPaused
                    && savedBooking.status === 'pending'
                    && !getPayosTerminalState(savedBooking) && (
                    <div className="payment-status failed" role="status">
                      <p>Đã tạm dừng một hoặc nhiều tác vụ kiểm tra tự động sau nhiều lỗi. Booking chưa được xác nhận.</p>
                      <button className="secondary" type="button" onClick={retryPaymentStatusPolling}>Kiểm tra lại trạng thái</button>
                    </div>
                  )}
                  {paymentResult === 'unavailable' && (
                    <div className="payment-status failed" role="alert"><strong>Không thể tiếp tục đơn hàng</strong><p>{bookingError}</p><button className="secondary" type="button" onClick={returnToSeats}>Quay lại chọn ghế</button></div>
                  )}
                </>
              ) : (
                <>
                  <span className="eyebrow red">THANH TOÁN MÔ PHỎNG</span>
                  <h2>Chọn phương thức</h2>
                  <p className="payment-demo-note">DEMO · Không kết nối ngân hàng, không trừ tiền thật và không yêu cầu thông tin bí mật.</p>
                  <div className="payment-method-list" role="group" aria-label="Phương thức thanh toán DEMO">
                    {DEMO_PAYMENT_METHODS.map((method, index) => (
                      <button
                        className={`payment-method${paymentMethod === method.id ? ' selected' : ''}`}
                        type="button"
                        key={method.id}
                        aria-pressed={paymentMethod === method.id}
                        disabled={paymentSending}
                        onClick={() => {
                          setPaymentMethod(method.id)
                          setBookingError('')
                          if (paymentResult === 'failed') setPaymentResult('')
                        }}
                      >
                        <span className="payment-method-icon">{['↗', '◈', '▤'][index]}</span>
                        <span><strong>{method.title}</strong><small>DEMO</small></span>
                        <i aria-hidden="true">{paymentMethod === method.id ? '✓' : ''}</i>
                      </button>
                    ))}
                  </div>
                  <div className="payment-method-info">
                    <strong>{DEMO_PAYMENT_METHODS.find((method) => method.id === paymentMethod)?.title}</strong>
                    <p>{DEMO_PAYMENT_METHODS.find((method) => method.id === paymentMethod)?.detail}</p>
                  </div>
                  {paymentResult === 'processing' && <p className="payment-status processing" role="status">Đang xử lý thanh toán DEMO…</p>}
                  {paymentResult === 'failed' && bookingError && <p className="payment-status failed" role="alert">{bookingError}</p>}
                  {paymentResult === 'expired' && (
                    <div className="payment-status failed" role="alert"><strong>Đơn hàng đã hết hạn</strong><p>{bookingError}</p><button className="secondary" type="button" onClick={returnToSeats}>Chọn lại ghế</button></div>
                  )}
                  {paymentResult === 'unavailable' && (
                    <div className="payment-status failed" role="alert"><strong>Ghế không còn được giữ</strong><p>{bookingError}</p><button className="secondary" type="button" onClick={returnToSeats}>Quay lại chọn ghế</button></div>
                  )}
                  <button
                    className="primary payment-submit"
                    type="button"
                    disabled={paymentSending || paymentResult === 'expired' || paymentResult === 'unavailable'}
                    onClick={() => confirmDemoPayment('success')}
                  >
                    {paymentSending ? 'Đang xử lý…' : 'Thanh toán ngay'}
                  </button>
                  {paymentResult !== 'expired' && paymentResult !== 'unavailable' && (
                    <button className="payment-failure-action" type="button" disabled={paymentSending} onClick={() => confirmDemoPayment('failure')}>Mô phỏng giao dịch thất bại</button>
                  )}
                </>
              )}
              <button className="payment-back" type="button" disabled={paymentSending} onClick={returnToSeats}>{paymentSending ? 'Đang giải phóng ghế…' : '← Quay lại chọn ghế'}</button>
            </section>
          </div>
        </section>
      )}

      {isConfirmationPage && (
        <section className="success-page">
          <div className="success-card">
            <div className="success-icon"><Icon name="ticket" size={34} /></div>
            <span className="eyebrow red">{savedBooking?.paymentMode === 'PAYOS' ? 'PAYOS ĐÃ XÁC NHẬN THANH TOÁN' : 'THANH TOÁN DEMO THÀNH CÔNG'}</span>
            <h2>Chúc bạn xem phim vui vẻ!</h2>
            <p>{savedBooking?.paymentMode === 'PAYOS'
              ? 'Thanh toán đã được xác nhận từ webhook PayOS hợp lệ. Vé đã được lưu vào lịch sử tài khoản.'
              : 'Đây là giao dịch mô phỏng, không trừ tiền thật. Vé đã được lưu vào lịch sử tài khoản.'}</p>
            <div className="success-ticket">
              <b>{savedBooking?.movieTitle || activeMovie?.title || selectedMovie?.title}</b>
              <span>{formatBookingDate(selectedDate)} · {selectedTime} · Ghế {selectedSeats.join(', ')}</span>
              <span>{savedBooking?.cinemaName || 'CINEPULSE Landmark'} · {savedBooking?.roomName || 'Rạp 5'}</span>
              {savedBooking?.id && <small>Mã đặt vé: {savedBooking.id}</small>}
              <small>Phương thức: {savedBooking?.paymentMode === 'PAYOS'
                ? `Chuyển khoản PayOS · ${savedBooking.payosPayment?.transactionReference || ''}`
                : DEMO_PAYMENT_METHODS.find((method) => method.id === savedBooking?.paymentMethod)?.title || 'DEMO'}</small>
              <small>Trạng thái: {savedBooking?.paymentMode === 'PAYOS' ? 'PAYOS CONFIRMED' : 'DEMO SUCCESS'}</small>
              <strong>{Number(savedBooking?.total || 0).toLocaleString('vi-VN')}đ</strong>
            </div>
            <div className="confirmation-actions">
              <button className="primary" type="button" onClick={() => navigate('/bookings')}>Xem vé của tôi</button>
              <button className="secondary" type="button" onClick={() => { setSelectedSeats([]); navigate('/') }}>Về trang chủ</button>
            </div>
          </div>
        </section>
      )}

      {trailerModalState !== 'closed' && trailerMovie && (
        <div
          className={`trailer-modal-backdrop${trailerModalState === 'closing' ? ' is-closing' : ''}`}
          onClick={(event) => {
            if (event.target === event.currentTarget) setTrailerModalState('closing')
          }}
        >
          <section className="trailer-modal" role="dialog" aria-modal="true" aria-labelledby="trailer-modal-title">
            <header className="trailer-modal-header">
              <h2 id="trailer-modal-title">Trailer · {trailerMovie.title}</h2>
              <button
                ref={trailerCloseButtonRef}
                className="trailer-modal-close"
                type="button"
                aria-label="Đóng trailer"
                onClick={() => setTrailerModalState('closing')}
              >
                ×
              </button>
            </header>
            <div className="trailer-modal-player">
              {trailerModalState === 'open' && <TrailerPlayer key={trailerMovie.id} movie={trailerMovie} />}
            </div>
          </section>
        </div>
      )}
    </main>
  )
}

export default App

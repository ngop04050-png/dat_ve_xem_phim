import { useState } from 'react'
import { useAuth } from './auth/AuthContext.jsx'

const authErrorMessages = {
  'auth/email-already-in-use': 'Email này đã được đăng ký.',
  'auth/invalid-email': 'Email không hợp lệ.',
  'auth/invalid-credential': 'Email hoặc mật khẩu không chính xác.',
  'auth/weak-password': 'Mật khẩu cần có ít nhất 6 ký tự.',
  'auth/user-disabled': 'Tài khoản này hiện không thể đăng nhập.',
  'auth/too-many-requests': 'Có quá nhiều lần thử. Vui lòng thử lại sau.',
  'auth/account-exists-with-different-credential': 'Email này đã dùng phương thức đăng nhập khác. Hãy đăng nhập bằng phương thức ban đầu.',
  'auth/network-request-failed': 'Không thể kết nối. Vui lòng kiểm tra mạng.',
  'auth/operation-not-allowed': 'Phương thức này chưa được bật trong Firebase Authentication.',
  'auth/unauthorized-domain': 'Tên miền hiện tại chưa được cho phép trong cấu hình Firebase Authentication.',
  'auth/popup-blocked': 'Trình duyệt đã chặn cửa sổ đăng nhập. Hãy cho phép cửa sổ bật lên rồi thử lại.',
  'auth/popup-closed-by-user': 'Cửa sổ đăng nhập đã bị đóng trước khi hoàn tất.',
}

function getAuthErrorMessage(error) {
  if (error.message === 'Firebase chưa được cấu hình.') {
    return 'Chưa cấu hình Firebase. Hãy điền các biến VITE_FIREBASE_* theo .env.example.'
  }
  return authErrorMessages[error.code] || 'Không thể xác thực tài khoản. Vui lòng thử lại.'
}

export function AuthPage({ mode, onNavigate, onSuccess }) {
  const { isConfigured, signIn, signInWithGoogle, signInWithFacebook, register, sendPasswordReset } = useAuth()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const isRegister = mode === 'register'
  const isReset = mode === 'forgot-password'
  const isLogin = mode === 'login'

  const submit = async (event) => {
    event.preventDefault()
    setError('')
    setNotice('')
    if (isRegister && password !== confirmation) {
      setError('Mật khẩu nhập lại chưa khớp.')
      return
    }

    setBusy(true)
    try {
      if (isReset) {
        await sendPasswordReset(email)
        setNotice('Nếu email có tài khoản, hướng dẫn đặt lại mật khẩu sẽ được gửi đến hộp thư.')
      } else {
        if (isRegister) await register(email, password, name)
        else await signIn(email, password)
        onSuccess()
      }
    } catch (authError) {
      setError(getAuthErrorMessage(authError))
    } finally {
      setBusy(false)
    }
  }

  const submitSocialSignIn = async (provider) => {
    setError('')
    setNotice('')
    setBusy(true)
    try {
      if (provider === 'google') await signInWithGoogle()
      else await signInWithFacebook()
      onSuccess()
    } catch (authError) {
      setError(getAuthErrorMessage(authError))
    } finally {
      setBusy(false)
    }
  }

  const title = isReset ? 'Đặt lại mật khẩu' : isRegister ? 'Tạo tài khoản' : 'Đăng nhập'

  return (
    <section className="account-page auth-page">
      <div className="auth-panel">
        <div className="account-card auth-card">
          <button className="auth-brand" type="button" onClick={() => onNavigate('/')}>
            <span className="brand-mark">C</span>
            <span>CINEPULSE</span>
          </button>
          <h1>{isReset ? title : isRegister ? title : 'Chào mừng trở lại'}</h1>
          <p className="account-intro">{isReset ? 'Nhập email để nhận hướng dẫn đặt lại mật khẩu.' : isRegister ? 'Tạo tài khoản để quản lý vé và lịch sử đặt phim.' : 'Đăng nhập để quản lý vé và lịch sử đặt phim.'}</p>
          {!isConfigured && <p className="account-config" role="status">Firebase chưa được cấu hình. Hãy thiết lập biến môi trường trong .env.example để bật xác thực.</p>}
          {!isReset && (
            <>
              <div className="account-socials">
                <button
                  className="account-social-button"
                  type="button"
                  disabled={busy || !isConfigured}
                  onClick={() => submitSocialSignIn('google')}
                >
                  <span className="social-google-mark" aria-hidden="true">G</span>
                  <span>Tiếp tục với Google</span>
                </button>
                <button
                  className="account-social-button"
                  type="button"
                  disabled={busy || !isConfigured}
                  onClick={() => submitSocialSignIn('facebook')}
                >
                  <span className="social-facebook-mark" aria-hidden="true">f</span>
                  <span>Tiếp tục với Facebook</span>
                </button>
              </div>
              <div className="account-divider">{isRegister ? 'hoặc đăng ký bằng email' : 'hoặc đăng nhập bằng email'}</div>
            </>
          )}
          <form onSubmit={submit}>
            {isRegister && (
              <label className="account-field">
                <span>Họ tên</span>
                <input autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} required />
              </label>
            )}
            <label className="account-field">
              <span>Email</span>
              <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            {!isReset && (
              <label className="account-field">
                <span>Mật khẩu</span>
                <input type="password" autoComplete={isRegister ? 'new-password' : 'current-password'} minLength={6} value={password} onChange={(event) => setPassword(event.target.value)} required />
              </label>
            )}
            {isRegister && (
              <label className="account-field">
                <span>Nhập lại mật khẩu</span>
                <input type="password" autoComplete="new-password" minLength={6} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required />
              </label>
            )}
            {isLogin && <div className="auth-forgot-link"><button type="button" onClick={() => onNavigate('/forgot-password')}>Quên mật khẩu?</button></div>}
            {error && <p className="account-error" role="alert">{error}</p>}
            {notice && <p className="account-notice" role="status">{notice}</p>}
            <button className="primary account-submit" type="submit" disabled={busy || !isConfigured}>
              {busy ? 'Đang xử lý…' : title}
            </button>
          </form>
          <div className="account-links">
            {isReset
              ? <button type="button" onClick={() => onNavigate('/login')}>Quay lại đăng nhập</button>
              : <button type="button" onClick={() => onNavigate(isRegister ? '/login' : '/register')}>{isRegister ? 'Đã có tài khoản? Đăng nhập' : 'Chưa có tài khoản? Đăng ký'}</button>}
          </div>
        </div>
      </div>
    </section>
  )
}

export function AccountPage({ page, bookings, loading, error, onRetry, onSignOut, onNavigate }) {
  const { user } = useAuth()
  const [selectedBooking, setSelectedBooking] = useState(null)
  const title = page === 'bookings' ? 'Lịch sử đặt vé' : 'Hồ sơ cá nhân'
  const dateLabel = (value) => {
    if (!value) return 'Chưa cập nhật'
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('vi-VN')
  }

  return (
    <section className="account-page account-page-wide">
      <div className="account-card account-profile">
        <span className="eyebrow red">TÀI KHOẢN CINEPULSE</span>
        <h1>{title}</h1>
        {page === 'profile' ? (
          <>
            {user?.photoURL && <img className="profile-avatar" src={user.photoURL} alt="" />}
            <dl className="profile-details">
              <div><dt>Họ tên</dt><dd>{user?.displayName || 'Chưa cập nhật'}</dd></div>
              <div><dt>Email</dt><dd>{user?.email || 'Chưa cập nhật'}</dd></div>
              <div><dt>Phương thức</dt><dd>{user?.providerData?.map((provider) => {
                if (provider.providerId === 'google.com') return 'Google'
                if (provider.providerId === 'facebook.com') return 'Facebook'
                if (provider.providerId === 'password') return 'Email'
                return provider.providerId
              }).join(', ') || 'Firebase'}</dd></div>
            </dl>
            <div className="account-page-actions">
              <button className="primary" type="button" onClick={() => onNavigate('/bookings')}>Xem lịch sử đặt vé</button>
              <button className="secondary" type="button" onClick={onSignOut}>Đăng xuất</button>
            </div>
          </>
        ) : (
          <>
            <p className="account-intro">{user?.email}</p>
            {loading ? <p role="status">Đang tải lịch sử đặt vé…</p>
              : error ? <div className="error-state"><p role="alert">{error}</p><button type="button" onClick={onRetry}>Thử lại</button></div>
                : bookings.length ? (
                  <div className="booking-history">
                    {bookings.map((booking) => (
                      <article className="history-item" key={booking.id}>
                        {booking.posterUrl && <img className="history-poster" src={booking.posterUrl} alt={`Poster ${booking.movieTitle || 'phim'}`} />}
                        <div>
                          <h2>{booking.movieTitle || `Phim ${booking.movieId}`}</h2>
                          <p>{booking.date} · {booking.time} · Ghế {booking.seats.join(', ')}</p>
                          <small>Đặt lúc {dateLabel(booking.createdAt)}</small>
                          <small> · {booking.paymentStatus === 'refund_required' ? 'Thanh toán muộn - cần hỗ trợ' : booking.paymentStatus === 'amount_mismatch' ? 'Sai số tiền - cần hỗ trợ' : booking.paymentStatus === 'payment_creation_failed' ? 'Không tạo được link thanh toán' : booking.status === 'paid' ? (booking.paymentMode === 'PAYOS' ? 'Đã thanh toán PayOS' : 'Đã thanh toán DEMO') : booking.status === 'cancelled' ? 'Đã hủy' : booking.status === 'expired' ? 'Đơn hàng hết hạn' : booking.status === 'payment_failed' ? 'Thanh toán thất bại' : 'Chờ thanh toán'}</small>
                        </div>
                        <div className="history-item-actions">
                          <strong>{Number(booking.total || 0).toLocaleString('vi-VN')}đ</strong>
                          <button type="button" onClick={() => setSelectedBooking(selectedBooking?.id === booking.id ? null : booking)}>Chi tiết</button>
                        </div>
                        {selectedBooking?.id === booking.id && (
                          <div className="booking-detail-inline" role="region" aria-label={`Chi tiết vé ${booking.id}`}>
                            <p><b>Mã vé:</b> {booking.id}</p>
                            <p><b>Phim:</b> {booking.movieTitle}</p>
                            <p><b>Ngày chiếu:</b> {booking.date}</p>
                            <p><b>Suất chiếu:</b> {booking.time}</p>
                            <p><b>Ghế:</b> {booking.seats.join(', ')}</p>
                            <p><b>Tổng tiền:</b> {Number(booking.total || 0).toLocaleString('vi-VN')}đ</p>
                            <p><b>Phương thức:</b> {booking.paymentMode === 'PAYOS' ? 'Chuyển khoản PayOS' : booking.paymentMethod === 'bank_transfer_demo' ? 'Chuyển khoản DEMO' : booking.paymentMethod === 'wallet_demo' ? 'Ví điện tử DEMO' : booking.paymentMethod === 'card_demo' ? 'Thẻ ngân hàng DEMO' : 'Chưa thanh toán'}</p>
                            <p><b>Mã đặt vé:</b> {booking.id}</p>
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                ) : <div className="empty-state">Bạn chưa có vé nào trong lịch sử.</div>}
            <div className="account-page-actions">
              <button className="secondary" type="button" onClick={() => onNavigate('/profile')}>Hồ sơ cá nhân</button>
              <button className="secondary" type="button" onClick={onSignOut}>Đăng xuất</button>
            </div>
          </>
        )}
      </div>
    </section>
  )
}

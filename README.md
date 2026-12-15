# CINEPULSE

## 1. Giới thiệu

CINEPULSE là website đặt vé xem phim trực tuyến được xây dựng cho đồ án môn học/tiểu luận Công nghệ thông tin. Hệ thống cho phép người dùng xem phim, chọn suất chiếu, chọn ghế, đặt vé và thanh toán QR qua PayOS.

## 2. Mục tiêu

- Hiển thị và tìm kiếm 20 bộ phim trong dữ liệu hiện có.
- Cho người dùng xem chi tiết phim và trailer.
- Cho phép đăng ký, đăng nhập và xem lịch sử đặt vé.
- Lưu vé và kiểm tra ghế đã đặt qua backend.
- Cung cấp trang quản trị đơn giản.
- Tạo thanh toán QR ngân hàng qua PayOS; giữ luồng DEMO khi PayOS chưa được cấu hình.

## 3. Công nghệ

- React và Vite cho giao diện.
- Express cho API backend.
- Firebase Authentication cho tài khoản Email/Password, Google và Facebook.
- Firebase Admin SDK và Cloud Firestore cho dữ liệu vé, tài khoản Admin và xác minh token.
- CSS thuần để dễ đọc và chỉnh sửa.

## 4. Chức năng chính

### Người dùng

- Xem danh sách phim đang chiếu/sắp chiếu.
- Tìm theo tên và lọc theo thể loại.
- Xem poster, mô tả, đạo diễn, diễn viên, thời lượng và độ tuổi.
- Xem trailer YouTube hoặc video hợp lệ.
- Đăng ký, đăng nhập bằng Email/Password, Google hoặc Facebook, đăng xuất.
- Chọn ngày, giờ chiếu và ghế.
- Xem tổng tiền và xác nhận đặt vé.
- Thanh toán mô phỏng thành công hoặc thất bại.
- Xem lịch sử và chi tiết vé.

### Admin

- Thống kê số phim, vé và người dùng.
- Thêm, sửa, xóa phim.
- Quản lý danh sách suất chiếu.
- Xem và cập nhật trạng thái đặt vé.
- Xem danh sách tài khoản.

## 5. Cấu trúc thư mục

```text
src/
  App.jsx                 Giao diện chính và trang Admin
  AccountPages.jsx        Trang đăng nhập, đăng ký, tài khoản
  App.css                 Giao diện website
  auth/                   Cấu hình và AuthContext
  services/api.js         Gửi API kèm Firebase token
data/
  cinepulse-vietnam-movies-20.json
server.js                 API Express và xác minh Firebase
firestore.rules           Quy tắc Firestore
.env.example              Mẫu biến môi trường
```

## 6. Cài đặt

```bash
npm install
```

Không commit thư mục `node_modules`, file `.env` hoặc private key.

## 7. Chạy website

Nếu frontend và backend đang chạy, chỉ cần mở trình duyệt:

```text
http://localhost:5173
```

Nếu cần chạy lại sau khi thay đổi cấu hình:

```bash
npm run dev
```

Lệnh trên chạy frontend và API trong cùng một tiến trình npm.

## 8. Cấu hình Firebase

### Frontend

Trong Firebase Console:

1. Tạo project CINEPULSE.
2. Mở **Authentication > Sign-in method** và bật các phương thức **Email/Password**, **Google** và **Facebook** muốn sử dụng.
3. Mở **Project settings > Your apps** và tạo Web app.
4. Sao chép `.env.example` thành `.env`.
5. Điền các giá trị từ Web app:

```text
VITE_FIREBASE_API_KEY=
VITE_FIREBASE_AUTH_DOMAIN=
VITE_FIREBASE_PROJECT_ID=
VITE_FIREBASE_APP_ID=
```

Không đặt API Admin, private key hoặc service account trong biến `VITE_*`.

Với Facebook, tạo ứng dụng tại Meta for Developers, thêm sản phẩm **Facebook Login** và nhập **App ID** cùng **App Secret** trong cấu hình nhà cung cấp Facebook của Firebase. Sao chép OAuth redirect URI Firebase hiển thị vào phần **Valid OAuth Redirect URIs** của ứng dụng Meta. Trong Firebase Authentication, thêm tên miền đang chạy (ví dụ `localhost`) vào **Authorized domains**. Các nút đăng nhập xã hội dùng popup và tạo tài khoản Firebase khi người dùng đăng nhập lần đầu.

### Backend và Firestore

Trong Firebase Console:

1. Mở **Firestore Database** và tạo database.
2. Mở **Project settings > Service accounts**.
3. Tạo private key và lưu file JSON ở ngoài thư mục dự án công khai.
4. Trên máy chạy backend, cấu hình:

```text
FIREBASE_PROJECT_ID=<project ID>
GOOGLE_APPLICATION_CREDENTIALS=<đường dẫn tuyệt đối đến file JSON>
```

Có thể dùng `FIREBASE_SERVICE_ACCOUNT_JSON` thay cho đường dẫn file, nhưng biến này phải được giữ bí mật.

## 9. Quy trình đặt vé

1. Chọn một phim.
2. Chọn ngày chiếu không thuộc quá khứ.
3. Chọn giờ chiếu.
4. Chọn ghế trống.
5. Kiểm tra tổng tiền.
6. Chưa đăng nhập thì chuyển sang trang đăng nhập.
7. Xác nhận đặt vé.
8. Quét QR và thanh toán trong thời hạn giữ ghế 15 phút.
9. Webhook đã xác minh chữ ký PayOS mới xác nhận vé và ghi nhận thanh toán.
10. Vé được lưu theo tài khoản và xuất hiện trong lịch sử.

Backend kiểm tra lại ghế trước khi lưu vé. Ghế đã đặt không thể chọn lại.

## 10. Cách sử dụng Admin

Không đặt mật khẩu Admin cố định trong code.

Tài khoản Admin có thể được cấp bằng:

```text
ADMIN_UIDS=<UID tài khoản Admin, cách nhau bằng dấu phẩy>
```

Hoặc dùng custom claim `admin: true` qua Firebase Admin SDK.

Sau khi đăng nhập bằng tài khoản Admin, truy cập trang `/admin` để quản lý dữ liệu cơ bản.

## 11. Thanh toán PayOS

Backend dùng `@payos/node` 2.0.6. Booking mới được tính ở backend theo giá cố định 30.000 VNĐ/ghế; booking cũ tiếp tục dùng đơn giá đã lưu (bao gồm booking PayOS còn pending). Mã đơn hàng PayOS và thông tin thanh toán được lưu cùng booking trong Firestore. Chỉ webhook được xác minh bằng `payos.webhooks.verify()` mới được phép chuyển booking PayOS sang `paid`; thông tin redirect từ trình duyệt không xác nhận giao dịch.

Trên Render, thêm các biến môi trường backend:

```text
PAYOS_CLIENT_ID=
PAYOS_API_KEY=
PAYOS_CHECKSUM_KEY=
FRONTEND_URL=https://dat-ve-xem-phim-one.vercel.app
```

Ba biến PayOS lấy từ kênh thanh toán trong PayOS và phải được giữ bí mật. Không đặt chúng trong biến `VITE_*`, frontend hoặc kho mã nguồn. `FRONTEND_URL` dùng để tạo URL quay về; nếu bỏ trống, backend dùng website production đã cấu hình mặc định.

Trong cấu hình webhook của kênh PayOS, đăng ký URL công khai:

```text
https://dat-ve-xem-phim-9ror.onrender.com/api/payments/payos/webhook
```

PayOS phải truy cập được endpoint này qua HTTPS. Khi đủ cả ba credentials, booking mới dùng PayOS. Nếu thiếu hoặc cấu hình chưa đầy đủ, booking mới không tự chuyển sang DEMO và API PayOS từ chối tạo thanh toán với HTTP 503. Chế độ DEMO chỉ được bật rõ ràng bằng `ENABLE_DEMO_PAYMENTS=true` khi `NODE_ENV` là `development` hoặc `test`; production luôn từ chối DEMO dù có đặt cờ này. Các booking DEMO cũ vẫn có thể xem và quản lý, nhưng không thể thanh toán DEMO trên production. Không xác nhận giao dịch chuyển tiền thật chỉ để thử nghiệm.

Tài liệu PayOS công khai hiện không nêu bảo đảm retry theo HTTP status cho webhook. Backend chỉ trả HTTP 202 sau khi receipt đã được lưu; không dựa vào PayOS gửi lại để xử lý sự kiện. Admin đã xác thực có thể xem receipt chưa xử lý tại `GET /api/admin/payos/reconciliation` (dùng `?cursor=<nextCursor>` để phân trang) và yêu cầu đối soát tại `POST /api/admin/payos/reconciliation/:groupId/:eventId`. Khi đối soát, backend xác minh lại chữ ký payload đã lưu rồi chạy lại các kiểm tra đơn hàng, số tiền, mã link, reference, thời hạn và seat lock. Receipt thiếu payload có chữ ký hoặc không đủ điều kiện vẫn chờ đối soát, không tự xác nhận thanh toán.

## 12. Thanh toán DEMO

Để thử nghiệm cục bộ/CI, đặt `NODE_ENV=development` (hoặc `test`) và `ENABLE_DEMO_PAYMENTS=true`. Thiếu biến, đặt giá trị khác `true`, hoặc dùng môi trường khác sẽ tắt DEMO. Nếu PayOS chưa đủ credentials và DEMO không được bật rõ ràng, booking mới vẫn không thể thanh toán; API trả lỗi cấu hình thay vì xác nhận giao dịch mô phỏng. Không nhập số thẻ, mật khẩu hay OTP vào chế độ DEMO.

## 13. Kiểm tra

```bash
npm run lint
npm run build
```

Khi Firebase đã cấu hình, cần kiểm tra:

- Đăng ký tài khoản Email/Password.
- Đăng nhập và đăng xuất.
- Đặt vé bằng tài khoản.
- Lịch sử và chi tiết vé.
- Tạo mã QR PayOS bằng thông tin sandbox/test channel.
- Xác minh webhook, thanh toán lặp và booking hết hạn.
- Thanh toán DEMO khi PayOS chưa được cấu hình.
- Hai người không thể đặt trùng ghế.
- Trang Admin chỉ truy cập được với tài khoản Admin.

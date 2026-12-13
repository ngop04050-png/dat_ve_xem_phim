# CINEPULSE

## 1. Giới thiệu

CINEPULSE là website đặt vé xem phim trực tuyến được xây dựng cho đồ án môn học/tiểu luận Công nghệ thông tin. Hệ thống cho phép người dùng xem phim, chọn suất chiếu, chọn ghế, đặt vé và thanh toán mô phỏng.

## 2. Mục tiêu

- Hiển thị và tìm kiếm 20 bộ phim trong dữ liệu hiện có.
- Cho người dùng xem chi tiết phim và trailer.
- Cho phép đăng ký, đăng nhập và xem lịch sử đặt vé.
- Lưu vé và kiểm tra ghế đã đặt qua backend.
- Cung cấp trang quản trị đơn giản.
- Dùng thanh toán DEMO, không trừ tiền thật.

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
8. Thanh toán mô phỏng.
9. Vé được lưu theo tài khoản và xuất hiện trong lịch sử.

Backend kiểm tra lại ghế trước khi lưu vé. Ghế đã đặt không thể chọn lại.

## 10. Cách sử dụng Admin

Không đặt mật khẩu Admin cố định trong code.

Tài khoản Admin có thể được cấp bằng:

```text
ADMIN_UIDS=<UID tài khoản Admin, cách nhau bằng dấu phẩy>
```

Hoặc dùng custom claim `admin: true` qua Firebase Admin SDK.

Sau khi đăng nhập bằng tài khoản Admin, truy cập trang `/admin` để quản lý dữ liệu cơ bản.

## 11. Thanh toán DEMO

Thanh toán trong CINEPULSE chỉ mô phỏng trạng thái vé:

- Chờ thanh toán.
- Thanh toán DEMO thành công.
- Thanh toán DEMO thất bại.
- Hết hạn sau 15 phút nếu chưa hoàn tất; ghế được giải phóng để người khác chọn.

Người dùng có thể chọn chuyển khoản, ví điện tử hoặc thẻ ở chế độ DEMO. Website không kết nối ngân hàng, ví điện tử hoặc cổng thanh toán thật; không nhập số thẻ, mật khẩu hay OTP. Giá vé và tổng tiền được tính ở backend, còn phương thức DEMO và trạng thái được lưu cùng vé trong Firestore.

## 12. Kiểm tra

```bash
npm run lint
npm run build
```

Khi Firebase đã cấu hình, cần kiểm tra:

- Đăng ký tài khoản Email/Password.
- Đăng nhập và đăng xuất.
- Đặt vé bằng tài khoản.
- Lịch sử và chi tiết vé.
- Thanh toán demo.
- Hai người không thể đặt trùng ghế.
- Trang Admin chỉ truy cập được với tài khoản Admin.

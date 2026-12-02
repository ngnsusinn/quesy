# Triển khai Quesy trên Vercel

Quesy dùng Vercel Container Runtime (beta) để chạy FastAPI cùng các công cụ OCR và render
có trong Dockerfile. Giao diện và API chạy cùng origin. Tectonic chạy trên server
đã có của bạn. [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)

## 1. Chuẩn bị dịch vụ

- **MySQL/MariaDB** truy cập được từ Vercel. Dùng `DATABASE_URL` với TLS. Với CA riêng,
  đặt thêm `DATABASE_SSL_CA_PEM`.
- **AWS S3** với bucket riêng tư dành cho Quesy. Cấp `s3:ListBucket` trên bucket
  và quyền đọc, ghi, xóa, hủy multipart upload trong prefix Quesy. Thêm lifecycle xóa
  `quesy/incoming/` sau ít nhất một ngày. Có thể đặt lifecycle riêng cho
  `quesy/composer/` nếu muốn tự dọn PDF xem trước.
- **Upstash QStash** để chuyển tác vụ số hóa tới container và thử lại khi lần chạy
  bị gián đoạn. Lấy token và hai signing key từ QStash.
- **Tectonic** truy cập được từ Vercel. `LATEX_API_URL` là địa chỉ đầy đủ tới
  endpoint `/compile`. Dùng HTTPS nếu server đi qua Internet.

Cấu hình CORS của bucket cho các origin Quesy được phép upload và đọc PDF. Thay địa
chỉ mẫu bằng domain thực tế, thêm origin Preview khi cần kiểm thử.

```json
[
  {
    "AllowedOrigins": ["https://quesy.example.com"],
    "AllowedMethods": ["POST", "GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["Accept-Ranges", "Content-Range", "Content-Length", "ETag"],
    "MaxAgeSeconds": 300
  }
]
```

## 2. Khởi tạo cơ sở dữ liệu

Đặt `DATABASE_URL` trong môi trường local hoặc trong `.env` của repo. Nếu cần
tạo admin, đặt `QUESY_ADMIN_EMAIL` và `QUESY_ADMIN_PASSWORD` (ít nhất 12 ký tự)
cho lần khởi tạo. Chạy từ thư mục gốc của repo.

```bash
python -m pip install -r requirements.txt
python -m scripts.prepare_vercel
```

Với dữ liệu đang dùng trên Docker, dừng ghi tệp trong lúc chuyển, sao lưu MySQL và
thư mục storage, rồi chạy lệnh sau trên máy có bản sao thư mục storage. Đặt thêm
các biến S3 giống môi trường Vercel. Lệnh tải tệp lên S3 và cập nhật đường dẫn cho
các tác vụ cũ có tệp tương ứng.

```bash
python -m scripts.prepare_vercel --import-storage ./storage
```

Chạy lại bước khởi tạo trước khi đưa phiên bản có thay đổi schema lên Production.

## 3. Cấu hình và deploy

Import repo vào Vercel, chọn thư mục gốc và preset **Container** theo `vercel.json`.
Trong Project Settings, đặt các biến sau cho môi trường tương ứng.

| Biến | Giá trị |
| --- | --- |
| `QUESY_SERVERLESS` | `1` |
| `ENVIRONMENT`, `DEBUG` | `production`, `false` |
| `SECRET_KEY` | Chuỗi bí mật ngẫu nhiên từ 32 ký tự, dùng chung giữa các instance |
| `DATABASE_URL` | DSN MySQL/MariaDB, cùng database đã khởi tạo |
| `LATEX_API_URL` | URL đầy đủ của server Tectonic, ví dụ `https://tectonic.example.com/compile` |
| `QUESY_S3_BUCKET`, `QUESY_S3_REGION` | Tên bucket và region AWS |
| `QUESY_S3_ACCESS_KEY_ID`, `QUESY_S3_SECRET_ACCESS_KEY` | Thông tin xác thực Amazon S3 |
| `QUESY_S3_PREFIX` | Mặc định `quesy`. Dùng prefix riêng cho Preview |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Thông tin xác thực QStash |
| `QUESY_PUBLIC_URL` | Origin HTTPS mà QStash gọi tới. Mặc định dùng domain Vercel của môi trường |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Dùng system variable tự động của Vercel nếu deployment có Protection |
| `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` | Cấu hình nhà cung cấp AI nếu cần số hóa bằng AI |

Giữ mặc định Container port 80 và Function duration 300 giây. Chọn vùng Function
gần cơ sở dữ liệu. Dùng cơ sở dữ liệu riêng nếu bật Preview có quyền ghi.
Triển khai từ Git hoặc bằng Vercel CLI.

```bash
vercel deploy
vercel deploy --prod
```

Sau khi deploy, mở `/health`, đăng nhập, thử xem trước LaTeX qua Tectonic và số hóa
một tài liệu. Kiểm tra tác vụ ở QStash và mở lại trang kết quả để xác nhận tệp vẫn
đọc được. Một lượt xuất hoặc số hóa phải hoàn tất trong giới hạn thực thi của
Function. [Giới hạn Vercel Functions](https://vercel.com/docs/functions/limitations)

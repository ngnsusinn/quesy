# Triển khai Quesy trên Vercel

Quesy dùng Vercel Container Runtime (beta) để chạy FastAPI cùng các công cụ OCR và render
có trong Dockerfile. Giao diện và API chạy cùng origin. Tectonic chạy trên server
đã có của bạn. [Vercel Container Runtime](https://vercel.com/docs/functions/runtimes/container)

## 1. Chuẩn bị dịch vụ

- **MySQL/MariaDB** truy cập được từ Vercel. Dùng `DATABASE_URL` với TLS. Với CA riêng,
  đặt thêm `DATABASE_SSL_CA_PEM`.
- **Cloudflare R2** với bucket riêng tư dành cho Quesy. Trong Cloudflare Dashboard,
  mở **R2 Object Storage → API Tokens → Manage**. Tạo R2 API token có quyền
  **Object Read & Write**, giới hạn trong bucket Quesy. Lưu **Access Key ID** và
  **Secret Access Key**. Thêm lifecycle xóa `quesy/incoming/` sau ít nhất một ngày.
  [Tạo API token R2](https://developers.cloudflare.com/r2/api/tokens/)
- **Upstash QStash** để chuyển tác vụ số hóa tới container và thử lại khi lần chạy
  bị gián đoạn. Lấy token và hai signing key từ QStash.
- **Tectonic** truy cập được từ Vercel. `LATEX_API_URL` là địa chỉ đầy đủ tới
  endpoint `/compile`. Dùng HTTPS nếu server đi qua Internet.

Mở **R2 → bucket → Settings → CORS Policy** và dùng cấu hình sau cho domain
Production. Thêm origin Preview khi cần kiểm thử.
[Hướng dẫn CORS của R2](https://developers.cloudflare.com/r2/buckets/cors/)

```json
[
  {
    "AllowedOrigins": ["https://quesy.vercel.app"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type", "Range"],
    "ExposeHeaders": ["Accept-Ranges", "Content-Range", "Content-Length", "ETag"],
    "MaxAgeSeconds": 300
  }
]
```

Nếu đang dùng Amazon S3, để trống `QUESY_S3_ENDPOINT_URL`, dùng region AWS
và cho phép `POST` thay cho `PUT` trong CORS. Khi chuyển bucket đã có dữ liệu
sang R2, sao chép các object giữ nguyên key và giữ cùng `QUESY_S3_PREFIX`.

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
các biến lưu trữ giống môi trường Vercel. Lệnh tải tệp lên bucket và cập nhật đường dẫn cho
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
| `QUESY_S3_ENDPOINT_URL` | URL S3 API của tài khoản Cloudflare, ví dụ `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `QUESY_S3_BUCKET` | Tên bucket R2 |
| `QUESY_S3_REGION` | `auto` cho R2 |
| `QUESY_S3_ACCESS_KEY_ID`, `QUESY_S3_SECRET_ACCESS_KEY` | Access Key ID và Secret Access Key của R2 API token |
| `QUESY_S3_PREFIX` | Mặc định `quesy`. Dùng prefix riêng cho Preview |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Thông tin xác thực QStash |
| `QUESY_PUBLIC_URL` | Origin HTTPS mà QStash gọi tới. Mặc định dùng domain Vercel của môi trường |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Dùng system variable tự động của Vercel nếu deployment có Protection |
| `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` | Cấu hình nhà cung cấp AI nếu cần số hóa bằng AI |

Dùng endpoint cấp tài khoản trong mục **S3 API** của Cloudflare, với tên bucket
đặt riêng trong `QUESY_S3_BUCKET`.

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

# Chạy Tectonic bằng Docker cho Quesy

Quesy gửi mã LaTeX tới `LATEX_API_URL`. Dịch vụ này dùng Tectonic 0.17.0 để biên dịch PDF ngay trên máy chạy Docker. Image lấy `ex_test.sty` từ `backend/templates/` của Quesy và tải sẵn các gói dùng trong mẫu đề khi build. [Bản phát hành Tectonic](https://github.com/tectonic-typesetting/tectonic/releases/tag/tectonic%400.17.0)

Cần Docker chạy Linux container và Docker Compose v2.20 trở lên. Image hỗ trợ `amd64` và `arm64`. Chạy các lệnh dưới đây từ thư mục gốc của repo `quesy` vì Docker cần đọc `backend/templates/ex_test.sty`.

## Quesy chạy trực tiếp trên máy

```powershell
docker compose -f tectonic/compose.yaml up -d --build --wait
curl.exe --fail http://127.0.0.1:8090/health
```

Lần build đầu có thể mất vài phút để tải các gói TeX. Khi kiểm tra nhận được `{"status": "ok"}`, đặt URL biên dịch trong tệp `.env` ở thư mục gốc của Quesy.

```dotenv
LATEX_API_URL=http://127.0.0.1:8090/compile
```

Nhấn `Ctrl+C` ở cửa sổ Quesy đang chạy, rồi khởi động lại để nạp `.env`.

```cmd
python start_server.py
```

Nếu terminal đã đặt `LATEX_API_URL`, giá trị của terminal được ưu tiên hơn `.env`. Xóa giá trị đó trong CMD bằng `set LATEX_API_URL=` nếu muốn Quesy đọc lại từ tệp.

Khi URL Tectonic chưa được nạp hoặc không kết nối được, Quesy có thể chuyển sang bộ biên dịch dự phòng. Cảnh báo `MathJax ... [WinError 2]` xuất hiện nếu Windows không tìm thấy chương trình `node` khi Quesy gọi MathJax.

## Quesy và Tectonic cùng chạy trong Docker

Dùng cấu hình bổ sung cùng Compose gốc. Quesy sẽ gọi `http://tectonic:8090/compile` qua mạng Docker và chờ Tectonic báo khỏe trước khi khởi động. Để đổi URL trong chế độ này, đặt `TECTONIC_DOCKER_API_URL` trong `.env` ở thư mục gốc. Dùng cùng tên project Compose nếu triển khai Quesy hiện tại bằng `-p`. Nếu đã khởi động Tectonic ở chế độ độc lập, hãy dừng container đó trước để giải phóng cổng `8090`. [Tài liệu Docker Compose](https://docs.docker.com/compose/how-tos/multiple-compose-files/include/)

```powershell
docker compose -f docker-compose.yml -f tectonic/compose.quesy.yaml up -d --build --wait
docker compose -f docker-compose.yml -f tectonic/compose.quesy.yaml ps
```

## Kiểm tra xuất PDF

Trong PowerShell, gửi mẫu có tiếng Việt, công thức, `ex_test` và bảng biến thiên TikZ. Mở `test_tectonic_smoke.pdf` để kiểm tra.

```powershell
$latex = Get-Content -Raw -Encoding UTF8 tectonic/smoke.tex
$json = @{ latex_code = $latex; timeout_s = 60 } | ConvertTo-Json -Compress
Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8090/compile' -Method Post `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) `
  -OutFile tectonic/test_tectonic_smoke.pdf
```

Sau đó mở Composer và biên dịch một đề mới. Quesy có thể trả PDF đã lưu khi biên dịch lại cùng nội dung. Xem log để xác nhận Tectonic nhận `POST /compile` và trả `200`. Với chế độ chạy chung, dùng cả hai cờ `-f` như ở trên.

```powershell
docker compose -f tectonic/compose.yaml logs --tail 50 tectonic
```

## Cổng, bộ nhớ đệm và lỗi biên dịch

- Cổng `8090` trên máy chủ chỉ lắng nghe ở `127.0.0.1`. Nếu cổng bận, đặt `$env:TECTONIC_PORT = '18090'` trước khi chạy Compose. Đổi `LATEX_API_URL` trong `.env` sang `http://127.0.0.1:18090/compile`. URL giữa các container vẫn dùng `tectonic:8090`.
- Volume `tectonic-cache` giữ các gói và định dạng TeX qua lần tạo lại container. Lúc build và khi tài liệu cần gói chưa có trong cache, Docker cần truy cập Internet để tải tài nguyên Tectonic. [Tài liệu cache Tectonic](https://tectonic-typesetting.github.io/book/latest/getting-started/first-document.html)
- Để kiểm tra dịch vụ trên trình duyệt, mở `http://127.0.0.1:8090/health`. `/compile` chỉ nhận `POST`, nên mở URL này bằng thanh địa chỉ sẽ trả `404`. Yêu cầu biên dịch nhận JSON với `latex_code` và `timeout_s`, trả PDF hoặc JSON có trường `detail`. Giới hạn mỗi yêu cầu là 2 MiB và 240 giây. API hiện chỉ nhận mã LaTeX. Tài liệu dùng `\includegraphics` với ảnh cục bộ cần một cách cung cấp ảnh cho máy biên dịch.
- Sau khi sửa `backend/templates/ex_test.sty`, chạy lại lệnh `up -d --build --wait` để đưa phiên bản mới vào image.

## Quay lại Tectonic remote

Nếu Quesy chạy trực tiếp, đổi `LATEX_API_URL` trong `.env` sang URL remote cũ và khởi động lại. Nếu Quesy chạy bằng Compose, đổi `TECTONIC_DOCKER_API_URL` trong `.env` và tạo lại container Quesy.

```powershell
docker compose -f docker-compose.yml -f tectonic/compose.quesy.yaml up -d --no-deps quesy
```

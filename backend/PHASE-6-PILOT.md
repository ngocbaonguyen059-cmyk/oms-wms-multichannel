# Giai đoạn 6 — Chạy thử và vận hành

## Mục tiêu và phạm vi

Giai đoạn này chuẩn bị backend cho một kho chạy thử song song với quy trình hiện tại. Dữ liệu đầu kỳ, chữ ký đầu/cuối ca, log lỗi, health check và lệnh sao lưu/khôi phục đã được thêm vào backend. Chưa chuyển hệ thống thành nguồn dữ liệu vận hành chính thức và chưa tự đồng bộ với OMS/WMS cũ.

Đây là phần backend trước: luồng CSV và ký ca đã có API quản lý theo phiên/CSRF, chưa có form quản lý mới trong dashboard.

Không dùng database development hoặc cổng demo 5173 làm môi trường chạy thử. Môi trường staging dùng cấu hình `OMS_ENV=staging`, `DEBUG=False`, cookie HTTPS và file SQLite riêng (`db.staging.sqlite3`) nếu chưa cấu hình PostgreSQL. Khi chia sẻ cho nhiều người, dùng PostgreSQL staging riêng, user riêng và HTTPS. Mẫu biến môi trường ở [staging.env.example](staging.env.example); nạp các giá trị bằng secret manager của máy chủ, không đưa mật khẩu thật vào file trong source.

Khi dùng PostgreSQL staging, tên database phải kết thúc bằng `_stage` hoặc `_staging`. Database, tài khoản, secret key, log và thư mục sao lưu staging phải tách khỏi production. Cấu hình hiện có không cung cấp web server production; triển khai staging cần WSGI/ASGI server và reverse proxy HTTPS do đơn vị vận hành chọn. Django `runserver` chỉ dùng local.

## Nhập tồn đầu kỳ đã đối soát

Tạo một kho pilot sạch, chưa có giao dịch tồn kho. File CSV UTF-8 có các cột sau; mã bin và SKU phải tồn tại trong kho/tổ chức.

```csv
bin_code,sku_code,quantity
A-01-1-1,SKU-001,125
A-01-1-2,SKU-002,24.500000
```

Mỗi cặp bin/SKU chỉ xuất hiện một lần. Tối đa 50.000 dòng và 10 MB. File gốc không được lưu trên máy chủ; backend lưu tên file, SHA-256, các dòng đã phân tích và hash nội dung.

1. Quản lý tạo batch `POST /api/v1/warehouses/{id}/inventory/opening-balances` bằng multipart form gồm `code` và `file`. Trạng thái ban đầu là `draft`; phản hồi có số dòng, tổng theo SKU và SHA-256 của file.
2. Đối chiếu số dòng, tổng từng SKU và mã SHA-256 với báo cáo độc lập từ hệ thống cũ. Trên Windows, hash file gốc bằng `Get-FileHash .\opening-stock.csv -Algorithm SHA256`.
3. Gửi `POST /api/v1/warehouses/{id}/inventory/opening-balances/{batchId}/reconcile` với `expectedLineCount`, `expectedSourceSha256` và danh sách `skuTotals` độc lập. Nếu một giá trị lệch, backend từ chối và chưa ghi tồn.
4. Sau trạng thái `reconciled`, quản lý gửi `POST .../{batchId}/post`. Backend chỉ chấp nhận nếu kho chưa có bất kỳ giao dịch tồn nào. Việc ghi tồn, sổ ledger, sự kiện bản đồ và trạng thái batch cùng commit trong một transaction. Gửi lại lệnh không tạo tồn lần hai.
5. Batch nháp/đã đối soát chưa post có thể hủy. Batch đã post không thể xóa; điều chỉnh sau đó phải dùng kiểm kê hoặc điều chỉnh có lý do.

API dùng cookie phiên và CSRF token như các API hiện có; chỉ warehouse manager được phép. Số lượng là số thập phân chính xác, tối đa 6 chữ số sau dấu chấm.

## Xác nhận số dư đầu và cuối ca

Quản lý gọi `GET /api/v1/warehouses/{id}/shift-signoffs/preview?shiftDate=2026-11-28&shiftCode=DAY&phase=opening`, rà tổng theo SKU, số vị trí và hash snapshot. Sau khi xác nhận cùng báo cáo kiểm kê, gửi:

```json
{
  "shiftDate": "2026-11-28",
  "shiftCode": "DAY",
  "phase": "opening",
  "idempotencyKey": "start-shift-20261128-day",
  "expectedSnapshotHash": "<hash lấy từ preview>",
  "confirmed": true,
  "note": "Opening balance checked against the signed count sheet."
}
```

Backend lưu người ký, giờ ký, hash, tổng SKU và snapshot từng bin/SKU bất biến. Nếu tồn thay đổi giữa preview và ký, lệnh bị từ chối để quản lý xem lại. Hash này ký nhận snapshot số dư của hệ thống; chênh lệch kiểm đếm vật lý phải được ghi bằng lệnh kiểm kê trước khi ký.

Cuối ca dùng cùng `shiftDate` và `shiftCode` với `phase=closing`. Preview cuối ca so tổng đầu ca + biến động ledger với tổng hiện tại. Nếu phép đối chiếu không khớp, backend chặn ký. Lịch sử xem tại `GET .../shift-signoffs`; chi tiết snapshot có phân trang tại `GET .../shift-signoffs/{signoffId}?limit=100&offset=0`.

## Log, health check và sao lưu

- `GET /healthz` chỉ trả `{"status":"ok"}` khi database thực sự trả lời; khi database lỗi, trả HTTP 503 và ghi lỗi vào log.
- Server error và lỗi database được ghi vào file xoay vòng mặc định `backend/logs/oms.log` (tối đa 5 MB × 5 file). Có thể đặt đường dẫn khác bằng `OMS_LOG_FILE`. Không log body đăng nhập, mật khẩu hoặc cookie.
- Từ thư mục `OMS-WMS/backend`, chạy `..\..\.venv\Scripts\python.exe manage.py operational_check` để kiểm tra kết nối database, migration, SQLite integrity, quyền ghi log và backup mới nhất.
- Chạy `..\..\.venv\Scripts\python.exe manage.py backup_db` để tạo archive có manifest SHA-256 trong `backend/backups/`. Lưu bản sao đã mã hóa sang thiết bị hoặc storage khác máy chủ; không chỉ giữ backup cạnh database.
- Kiểm tra một archive cụ thể bằng `..\..\.venv\Scripts\python.exe manage.py verify_backup "D:\\duong-dan\\oms-backup.sqlite3"`. PostgreSQL cần `pg_dump` và `pg_restore` trên máy vận hành.
- Tạo lịch sao lưu ở Task Scheduler hoặc hệ thống vận hành của máy chủ; thời điểm và thời hạn lưu giữ cần theo chính sách doanh nghiệp. Lệnh sao lưu không tự xóa archive cũ.

### Diễn tập phục hồi

1. Báo maintenance, ngừng nhận tác vụ mới và dừng toàn bộ web worker.
2. Chọn archive cùng môi trường; lệnh từ chối restore backup có `OMS_ENV` khác.
3. Từ thư mục `backend`, chạy `..\..\.venv\Scripts\python.exe manage.py restore_backup "D:\\duong-dan\\oms-backup.sqlite3" --confirm-replace --app-stopped`.
4. Restore tạo safety backup hiện trạng trước khi thay dữ liệu, kiểm tra hash/integrity, chạy migration và Django system check. Sau đó chạy `operational_check`, đăng nhập bằng tài khoản thử và đối chiếu tổng tồn/ledger trước khi mở lại dịch vụ.
5. Nếu restore lỗi, giữ app dừng, bảo toàn safety backup và làm theo quy trình sự cố của DBA. Không chạy lệnh restore khi app còn ghi dữ liệu.

## Kế hoạch chạy song song tại một kho

1. Chọn một kho pilot có quản lý chịu trách nhiệm; giữ quy trình OMS/WMS hiện tại làm nguồn chính trong giai đoạn so sánh.
2. Dùng staging tách biệt để luyện tạo danh mục, nhập file, reconcile, post, ký đầu/cuối ca, sao lưu và phục hồi.
3. Trước pilot, chốt mã bin/SKU, tồn đầu kỳ, quyền nhân viên, danh sách quản lý ký, giờ backup và kênh báo sự cố.
4. Mỗi ca, đối chiếu số dư OMS-WMS với báo cáo/quy trình hiện tại. Ghi sai lệch bằng kiểm kê/điều chỉnh có lý do; không sửa trực tiếp database.
5. Dừng pilot nếu có sai lệch chưa giải thích, mất ledger, không tạo/kiểm tra được backup, hoặc nhân viên không biết chuyển sang quy trình dự phòng.
6. Chỉ chuyển sang nguồn chính sau khi quản lý kho ký xác nhận kết quả pilot và đội vận hành hoàn tất diễn tập phục hồi.

## Khi hệ thống gián đoạn

- Nhân viên dừng nhận tác vụ mới nếu server không truy cập được. Xác nhận offline vẫn ở hàng đợi trên đúng thiết bị; không xóa browser data và không đăng nhập tài khoản khác để gửi lại.
- Quản lý báo điều phối, ghi lại thời điểm dừng và tiếp tục theo quy trình giấy/hiện tại. Không ghi lại giao dịch bằng tay vào database.
- Đội vận hành kiểm tra `/healthz`, log, database và backup gần nhất. Khôi phục chỉ trong maintenance window sau khi dừng toàn bộ worker.
- Sau phục hồi, chạy operational check, so ledger và snapshot đầu/cuối ca; chỉ mở lại khi quản lý xác nhận.

## Tiêu chí nghiệm thu giai đoạn

- [ ] Môi trường staging xác nhận database, secret, host và log riêng; không trỏ vào production.
- [ ] Kho pilot nhập tồn từ file đã đối chiếu hash, số dòng, tổng theo SKU; số dư ledger khớp kiểm kê.
- [ ] Quản lý ký được snapshot đầu ca và cuối ca; biến động có thể giải thích bằng ledger.
- [ ] Backup được lưu ngoài máy chủ, checksum/integrity được xác minh và diễn tập restore hoàn tất trên staging.
- [ ] Quản lý kho ký số dư đầu/cuối ca pilot; quy trình gián đoạn đã được diễn tập với nhân viên.

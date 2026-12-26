# Giai đoạn 5 — App nhân viên và bản đồ thời gian thực

## App nhân viên

Đây là ứng dụng scanner độc lập, không được gắn vào dashboard quản lý. Mở `http://127.0.0.1:5173/staff/?warehouse={id}` trên thiết bị kho; trang dùng chung phiên đăng nhập OMS-WMS. Operator chỉ thấy việc được giao; manager có thể xem hàng đợi và phân công picker. Viewer không được dùng scanner. Chọn tác vụ để quét mã hoặc nhập bằng tay; đầu đọc barcode dạng bàn phím cũng dùng được. Camera dùng BarcodeDetector trên trình duyệt hỗ trợ và cần HTTPS hoặc localhost cùng quyền camera; nhập mã vẫn dùng được nếu camera không hỗ trợ.

Nhân viên xác nhận đủ lượng của một tác vụ. Mỗi tác vụ đại diện một SKU ở một bin, nên một đơn lấy từ nhiều bin có thể sinh nhiều tác vụ. Khi máy chủ nhận xác nhận, hàng và phần giữ chuyển vào vị trí `transit` đã chọn. Tổng tồn kho không giảm cho đến khi xuất hàng.

Nếu lượng thực tế không khớp, dừng và báo quản lý kiểm kê/điều chỉnh, sau đó quản lý hủy hoặc lập lại đợt phù hợp. Không có lấy thiếu tự động; backend chỉ chấp nhận đủ lượng đã giao.

## Mất mạng và gửi lại

- Trang và các tệp cần thiết được service worker lưu trên cùng nguồn. Tác vụ gần nhất, hồ sơ hiển thị và yêu cầu xác nhận nằm trong IndexedDB của trình duyệt. Không lưu mật khẩu, cookie phiên hay token đăng nhập.
- Khi mất mạng, xác nhận được giữ cùng một `idempotencyKey` trên thiết bị. Trạng thái “Waiting to sync” nghĩa là chưa được máy chủ ghi nhận.
- Khi kết nối lại, app gửi lại cùng payload và key. Nếu phản hồi cũ bị mất, API trả lại sự kiện đã ghi nhận trước đó mà không tạo ledger entry hay hoàn thành tác vụ lần hai.
- Lệnh máy chủ từ chối (mã sai, quyền đổi, tác vụ đã giao lại hoặc revision cũ) cần được xem lại. App tải tác vụ mới để nhân viên xác nhận lại; lệnh bị từ chối không tự gửi lặp liên tục.
- Hàng đợi được tách theo ID nhân viên và kho. Nếu phiên đổi, công việc cũ không được gửi bằng tài khoản mới. Dữ liệu trình duyệt bị xóa sẽ làm mất lệnh chưa đồng bộ; đợi bộ đếm “Waiting to sync” về 0 trước khi xóa.
- Tác vụ phải được tải khi còn kết nối trước khi vào vùng mất mạng. Không thể nhận việc mới khi thiết bị hoàn toàn ngoại tuyến.

## Bản đồ cập nhật

Trong trang kho, sơ đồ **đã công bố** hiển thị trạng thái tồn theo từng bin. Chọn tầng kệ và bấm ô để xem SKU, lượng thực có, đã giữ và có thể cấp. Bản nháp chưa công bố không đổi hình tác nghiệp và thay layout không đổi ID bin. Màu bin lấy từ số dư và trạng thái trên máy chủ, không lấy từ localStorage demo.

Sau khi tồn, giữ hàng, bin hoặc layout được commit, backend ghi sự kiện outbox trong cùng giao dịch. Web nhận sự kiện có cursor rồi tải lại snapshot kho. Stream kiểm tra phiên và quyền hiện hành, gửi lại các sự kiện còn thiếu khi nối lại. Sự kiện chỉ báo phần dữ liệu đổi; snapshot đọc số dư mới nhất làm nguồn chính xác.

## API

Các API dùng cookie phiên hiện tại và phân quyền theo kho. App gửi `X-OMS-User` để chặn lệnh từ tab đăng nhập tài khoản cũ.

| Method | Đường dẫn sau `/api/v1/warehouses/{id}/` | Nội dung |
| --- | --- | --- |
| GET | `staff/tasks?status=pending&limit=100&offset=0` | Việc của nhân viên được giao; quản lý thấy việc chờ của kho |
| POST | `staff/tasks/{taskId}/complete` | `idempotencyKey`, `expectedTaskRevision`, `binCode`, `skuCode`, `quantity`, `stagingCode` |
| GET | `live-floor` | Layout đã công bố, bin, số dư và cursor snapshot |
| GET | `events?after={cursor}&user={userId}` | Luồng sự kiện SSE cho phiên đăng nhập hợp lệ |

Gửi lại cùng lệnh trả HTTP 200 và `replayed=true`; lần đầu thành công trả HTTP 201. Bin, SKU, số lượng, phân công và quyền được kiểm tra ở backend.

## Khởi động và giới hạn

Chạy **Launch OMS-WMS.vbs**, sau đó mở trực tiếp `http://127.0.0.1:5173/staff/?warehouse=hcm` trên thiết bị scanner. Dashboard quản lý không có nút dẫn tới app scanner. Giao diện dùng chung cookie đăng nhập và API backend qua cổng 5173.

Nếu kho chưa có vị trí trung chuyển, quản lý có thể tạo mã vị trí `transit` ngay tại trang Staff task app; nhân viên sẽ thấy hướng dẫn liên hệ quản lý cho đến khi cấu hình xong.

Trước khi vận hành thật, cần kiểm tra PostgreSQL, HTTPS, reverse proxy streaming và thiết bị quét thực tế. Chưa có app native, lấy một phần tác vụ, batch/serial/hạn dùng, hãng vận chuyển hay thông báo push. SQLite local không phải kiểm chứng tải đồng thời cho doanh nghiệp.

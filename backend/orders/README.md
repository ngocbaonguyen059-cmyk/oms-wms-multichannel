# Giai đoạn 4 — Đơn hàng và xuất kho

Backend dùng chung phiên đăng nhập, quyền theo kho, CSRF và sổ tồn của các giai đoạn trước.
Chưa nối vào giao diện demo Orders/Shipments; API không tự đưa dữ liệu demo vào database.

## Quy tắc nghiệp vụ đã chốt

- Đơn có nhiều dòng SKU, dùng đơn vị cơ sở và số lượng chính xác đến 6 chữ số thập phân. Không cho trùng SKU trong cùng đơn.
- Mặc định `allowPartial=false`: phải giữ đủ toàn bộ lượng còn thiếu của tất cả dòng. Thiếu một SKU thì toàn bộ thao tác giữ hàng bị hủy, không giữ dở các dòng khác.
- Với `allowPartial=true`, người dùng **chủ động chỉ định** SKU/số lượng cho đợt xuất. Bỏ `lines` nghĩa là yêu cầu toàn bộ lượng còn thiếu; hệ thống không tự giảm số lượng vì thiếu hàng. Không cho vượt lượng đã đặt.
- Một đơn chỉ có một đợt đang giữ/lấy/đóng gói tại một thời điểm. Sau khi xuất đợt đó, có thể tạo đợt tiếp theo mà không phải chờ giao hàng xong. Mỗi đợt xuất có một chứng từ riêng.
- Không xuất thiếu so với đợt đã chuẩn bị: phải lấy đủ và xác nhận số lượng đóng gói khớp từng SKU. Nếu thực tế thiếu, hủy giữ của đợt, kiểm kê/điều chỉnh có lý do, rồi tạo đợt phù hợp. Đơn không cho xuất từng phần phải chờ đủ hàng hoặc hủy và tạo đơn thay thế với chính sách phù hợp.
- Giữ hàng tự phân bổ qua các bin đủ điều kiện theo mã vị trí; không lấy hàng đã giữ cho đơn khác, bin bị blocked/reserved, receiving hoặc staging. Đây chưa phải FIFO/FEFO theo lô.
- Mỗi tác vụ lấy hàng gắn một phần giữ hàng tại một bin. Quản lý giao việc cho nhân viên/quản lý đang có quyền kho. Nhân viên chỉ hoàn tất việc được giao; quản lý có thể xác nhận thay và được ghi tên trong lịch sử.
- Lấy hàng chuyển cả hàng thực có và phần giữ sang vị trí `transit` (khu chờ xuất), chưa giảm tổng tồn kho. Tác vụ được xác nhận toàn bộ, chưa hỗ trợ lấy một phần của một tác vụ.
- Đóng gói ghi số kiện và xác nhận SKU/số lượng; xuất kho mới trừ `onHand` và `reserved` tại staging. Hệ thống tạo **một giao dịch xuất và một chứng từ bất biến cho mỗi đợt**.
- Giao hàng ghi thủ công đơn vị vận chuyển, mã vận đơn, người nhận và tham chiếu xác nhận giao hàng. Giao thất bại bắt buộc có lý do, không tự cộng lại tồn. Có thể xác nhận giao thành công sau lần thất bại.
- Hủy đợt trước khi xuất giải phóng giữ hàng, hủy việc lấy đang chờ và cho phép lập đợt mới. Hủy đơn đóng toàn bộ phần chưa xuất. Hàng đã lấy vẫn ở staging; nhân viên phải chuyển vị trí theo thực tế. Phần đã xuất và chứng từ không bị đảo/xóa. Hàng trả về cần quy trình trả hàng riêng.
- Mã đơn, dòng hàng và chính sách xuất không sửa qua API sau khi tạo trong phiên bản này; hủy phần chưa xuất và tạo đơn thay thế khi cần. Lịch sử vẫn được giữ.

## Phân quyền

| Vai trò | Thao tác |
| --- | --- |
| Viewer | Xem đơn, tác vụ, lịch sử, chứng từ trong kho được giao |
| Operator | Quyền xem + tạo đơn, giữ hàng, xác nhận lấy việc được giao, đóng gói, ghi nhận giao hàng |
| Manager | Tất cả trên + giao/giao lại việc, lấy thay nhân viên, xác nhận xuất, hủy giữ hoặc hủy đơn |

Mỗi yêu cầu kiểm tra lại quyền hiện hành; ID đơn/đợt/tác vụ/chứng từ phải thuộc kho trên URL.
Việc thu hồi quyền có hiệu lực ở yêu cầu tiếp theo của phiên đang mở. Chỉ quản lý xem danh sách nhân viên có thể giao việc.

## Tính toàn vẹn và gửi lại yêu cầu

Mỗi POST gửi `idempotencyKey` (8–80 ký tự chữ/số/`_`/`-`). Sau khi tạo đơn, mọi lệnh cần thêm `expectedRevision` từ lần đọc gần nhất.

- Gửi lại **cùng URL, key và payload** trả HTTP 200, `replayed=true` cùng kết quả đã lưu, không tạo giao dịch/chứng từ mới. Một lệnh mới thành công trả HTTP 201.
- Key được dùng cho nội dung khác: HTTP 409 `IDEMPOTENCY_CONFLICT`. Revision cũ: HTTP 409 `ORDER_CONFLICT`; tải lại và kiểm tra trước khi gửi lệnh mới.
- Kết quả gửi lại là snapshot tại thời điểm lệnh ban đầu. GET chi tiết để lấy trạng thái mới nhất.
- Bấm xuất lần nữa với key khác cũng bị chặn vì đợt đã xuất. Ràng buộc database chỉ cho một chứng từ và một giao dịch xuất gắn với đợt đó.
- Đơn, giữ hàng, số dư, sổ giao dịch, tác vụ và chứng từ cùng thành công hoặc cùng rollback. Cùng dùng khóa kho với inventory/layout; không có bảng tồn thứ hai trong OMS.
- SQLite khi có cạnh tranh ghi có thể trả HTTP 409 `CONFLICT`. Giữ nguyên key/payload để thử lại. PostgreSQL dùng khóa dòng kho; cần kiểm thử trên PostgreSQL trước triển khai thật.

## API

Tiền tố `/api/v1/warehouses/{warehouseId}`, không có dấu `/` cuối. Gửi cookie phiên và `X-CSRFToken` cho POST. Có thể gửi `X-OMS-User` để chặn thao tác từ tab của tài khoản cũ.

| Method | Đường dẫn sau tiền tố | Nội dung |
| --- | --- | --- |
| GET/POST | `/orders` | Danh sách / tạo đơn |
| GET | `/orders/{orderId}` | Chi tiết, revision, lượng đã giữ/xuất/giao/còn thiếu/hủy theo SKU, các đợt và tác vụ |
| GET | `/orders/{orderId}/history` | Sự kiện, người thực hiện, thời gian, lý do và snapshot từng revision |
| POST | `/orders/{orderId}/allocate` | Giữ đủ lượng yêu cầu và tạo đợt + tác vụ lấy |
| POST | `/orders/{orderId}/pick-tasks/{taskId}/assign` | `userId` |
| POST | `/orders/{orderId}/pick-tasks/{taskId}/pick` | `stagingLocationId` |
| POST | `/orders/{orderId}/shipments/{shipmentId}/pack` | `packageCount`, `lines:[{skuId,quantity}]` |
| POST | `/orders/{orderId}/shipments/{shipmentId}/dispatch` | `carrier`, `trackingReference` |
| POST | `/orders/{orderId}/shipments/{shipmentId}/delivery` | `outcome: delivered/failed`; giao thành công cần `deliveredTo`, `deliveryReference`; thất bại cần `reason` |
| POST | `/orders/{orderId}/shipments/{shipmentId}/release` | `reason`, hủy đợt và giải phóng giữ |
| POST | `/orders/{orderId}/cancel` | `reason`, hủy phần chưa xuất của đơn |
| GET | `/pick-tasks` | Danh sách việc, SKU, bin, người được giao, đơn và revision |
| GET | `/pick-assignees` | Nhân viên đang có quyền operator/manager tại kho |
| GET | `/dispatch-documents/{documentId}` | Mã chứng từ, giao dịch tồn và snapshot xuất hàng |

Danh sách đơn hỗ trợ `search` theo mã đơn, khách hoặc tham chiếu. Danh sách đơn, lịch sử và tác vụ hỗ trợ `limit` 1–100 (mặc định 50), `offset`.
Phản hồi lệnh có `{order, replayed}`, thêm `shipmentId`, `transactionId`, `documentId` hoặc `pickTaskId` tùy thao tác.

Ví dụ tạo đơn:

```json
{
  "idempotencyKey": "create-so-001",
  "code": "SO-001",
  "customerName": "Khách hàng A",
  "shipTo": "Địa chỉ nhận hàng",
  "reference": "PO-001",
  "allowPartial": true,
  "lines": [{"skuId": 1, "quantity": "10"}, {"skuId": 2, "quantity": "5"}]
}
```

Ví dụ chỉ giữ 6 đơn vị SKU 1 cho đợt đầu:

```json
{
  "idempotencyKey": "allocate-so-001-first",
  "expectedRevision": 1,
  "lines": [{"skuId": 1, "quantity": "6"}]
}
```

Dùng ID tác vụ trong `order.shipments[].allocations[]` để giao/lấy hàng; lấy revision mới từ kết quả mỗi thao tác.
`GET /inventory/reconcile` tiếp tục đối chiếu cả giữ hàng ở staging và các lần xuất.
API giải phóng Reservation cũ từ giai đoạn 3 sẽ từ chối giữ hàng của đơn OMS; cần đi qua hủy đợt/hủy đơn để không làm lệch tiến trình.

## Dữ liệu và kiểm thử

`Order → OrderLine`, `Shipment → Allocation → Reservation → PickTask`. `DispatchDocument` lưu snapshot xuất hàng; `OrderEvent` lưu lịch sử và kết quả chống gửi trùng. Số dư và mọi chênh lệch vẫn nằm trong inventory.
Migration bổ sung bảng orders và trường giao việc; quan hệ Reservation–StockTransaction đổi thành nhiều-một để hỗ trợ đơn nhiều dòng/bin, giữ nguyên các ID hiện có.

Chạy từ `OMS-WMS/backend` với môi trường Python sẵn có:

```powershell
..\..\.venv\Scripts\python.exe manage.py check
..\..\.venv\Scripts\python.exe manage.py makemigrations --check --dry-run
..\..\.venv\Scripts\python.exe manage.py test tests
..\..\.venv\Scripts\python.exe tests/smoke_orders_http.py
```

Smoke test tạo database tạm, chạy máy chủ local và dùng cookie/CSRF thật; không ghi hàng thử vào kho của người dùng.

Giới hạn: đây là backend local; chưa nối dashboard/app nhân viên, hãng vận chuyển, máy in/nhãn, chứng từ PDF, thanh toán, trả hàng hoặc lô/serial/FEFO. Chứng từ xuất là bản ghi JSON nghiệp vụ, không phải hóa đơn thuế. Chưa kiểm chứng PostgreSQL, tải vận hành hoặc môi trường triển khai nhiều máy.

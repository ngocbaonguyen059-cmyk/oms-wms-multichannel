# Giai đoạn 3 — Nhập kho và sổ tồn

Backend dùng chung tài khoản, phiên cookie, CSRF và quyền theo kho của giai đoạn 1.
Không đổi giao diện dashboard/editor trong giai đoạn này.

## Mô hình và quy tắc

- `Location`: vị trí `receiving` (nhận hàng), `transit` (trung chuyển/staging), hoặc `bin` liên kết một bin đã đăng ký. Chỉ vị trí bin đủ điều kiện mới cung cấp hàng cho đơn.
- `Receipt → ReceiptLine`: chứng từ nhận theo SKU và đơn vị cơ sở. Tạo chứng từ chưa tăng tồn; **post** mới ghi nhận hàng vào receiving. Một chứng từ chỉ được post một lần. Các dòng được post trong cùng giao dịch.
- `Balance`: số dư theo `(location, SKU)` và revision. Đây là bảng số dư để tra cứu nhanh, không phải nơi sửa tồn trực tiếp.
- `StockTransaction → LedgerEntry`: ghi chênh lệch thực có/giữ hàng, số dư sau giao dịch, revision, người thực hiện, thời gian, lý do và tham chiếu. Không có API sửa/xóa lịch sử. Sửa sai bằng giao dịch điều chỉnh mới, dẫn lại chứng từ sai trong `reference`.
- `Reservation`: giữ hàng theo `orderReference`. Tạo một `PickTask` ở trạng thái chờ; giải phóng giữ hàng đồng thời hủy tác vụ chờ. Giai đoạn 4 đã bổ sung [đơn hàng và thực thi lấy/đóng gói/xuất/giao](../orders/README.md). Giữ hàng được tạo bởi đơn OMS phải hủy qua đợt xuất/đơn tương ứng; API release cũ không được bỏ qua luồng này.
- `BinEvent`: lý do thay đổi trạng thái hoặc lưu trữ bin.

Các đại lượng:

| Trường | Ý nghĩa |
|---|---|
| `onHand` | Hàng thực có tại vị trí, bao gồm phần đã giữ cho đơn |
| `reserved` | Tổng giữ hàng còn hiệu lực |
| `unreserved` | `onHand - reserved`, chưa xét vị trí có đủ điều kiện xuất hay không |
| `availableToIssue` | `unreserved` tại bin đang hoạt động, trạng thái không phải blocked/reserved; tại receiving/transit bằng 0 |

Trạng thái `reserved` của **bin** là khóa cung ứng cả vị trí; nó không tự tạo một Reservation theo đơn. `occupied`/`partial` không cấm xuất hàng. Khi bin bị blocked, giữ hàng hiện có vẫn được bảo toàn để xử lý, không tự mất đi. Có thể chuyển phần hàng chưa giữ **ra khỏi** bin blocked để xử lý; không đưa thêm vào bin blocked.

Mọi lượng dùng đơn vị cơ sở của SKU, tối đa 6 chữ số thập phân và 999,999,999.999999 đơn vị cho mỗi số dư. API trả số lượng dưới dạng chuỗi. Cơ sở dữ liệu lưu số nguyên phần triệu đơn vị để tránh sai số cộng dồn trên SQLite. Chưa có quy đổi thùng/hộp, lô/serial, hạn dùng hay định giá hàng.

## Quyền và tính toàn vẹn

| Quyền kho | Được phép |
|---|---|
| Viewer | Xem số dư, chứng từ, lịch sử, tổng tồn và giữ hàng của kho được giao |
| Operator | Quyền xem + tạo/post chứng từ, đưa hàng vào bin/chuyển vị trí, giữ/giải phóng hàng |
| Manager | Tất cả trên + tạo vị trí, kiểm kê, điều chỉnh, đổi trạng thái/lưu trữ bin, đối chiếu sổ |

- Mỗi yêu cầu kiểm tra lại kho, tổ chức và quyền hiện tại. SKU phải cùng tổ chức, mọi vị trí phải thuộc kho trên URL. Chuyển liên kho chưa hỗ trợ.
- Giao dịch ghi khóa theo kho; các cập nhật số dư, lịch sử, chứng từ và giữ hàng thành công hoặc rollback cùng nhau. Không cho tồn âm hoặc giữ nhiều hơn thực có.
- Mọi lệnh thay đổi số lượng cần `idempotencyKey`: 8–80 ký tự ASCII chữ/số/`_`/`-`. Gửi lại **cùng nội dung và key** trả giao dịch ban đầu (`replayed: true`). Dùng lại key với nội dung khác trả 409. Sau timeout hoặc 409 do khóa SQLite, giữ nguyên key khi thử lại lệnh cũ.
- Tạo vị trí/chứng từ nháp không thay đổi tồn; mã vị trí/chứng từ duy nhất trong kho chặn tạo trùng.
- Kiểm kê cần `expectedRevision` lấy từ số dư vừa mở; nếu tồn hoặc giữ hàng đã đổi, trả `COUNT_CONFLICT`. Số đếm bằng số sổ vẫn tạo bản ghi xác nhận. Nếu chưa có số dư, revision ban đầu là 0.
- Điều chỉnh và kiểm kê bắt buộc có lý do. Không được giảm thực có xuống dưới lượng đã giữ; cần điều tra/giải phóng giữ hàng phù hợp trước khi ghi giảm.
- Bin còn hàng, giữ hàng hoặc tác vụ lấy hàng chờ không được archive. Bin trống được archive thay vì xóa vật lý; ID, mã, lịch sử vẫn giữ. Sơ đồ công bố được phép bỏ kệ sau khi các bin liên quan đã archive. Không tái sử dụng mã bin đã archive.
- Không sửa Balance trực tiếp bằng ORM/SQL trong các tích hợp mới. Chỉ dùng service ghi sổ trong transaction và khóa kho. Các service này được API bọc bởi `write_operation`.

## API

Tiền tố: `/api/v1/warehouses/{warehouseId}/inventory/`.
Đăng nhập và lấy CSRF từ `/api/v1/auth/session` / `/api/v1/auth/login` như giai đoạn 1.
Gửi cookie phiên, `Content-Type: application/json`, `X-CSRFToken` cho lệnh ghi. UI có thể gửi `X-OMS-User` để chặn lưu khi tài khoản đổi ở tab khác.

| Method | Đường dẫn | Chức năng |
|---|---|---|
| GET / POST | `locations` | Danh sách / tạo vị trí |
| GET / POST | `opening-balances` | Danh sách / tải CSV tồn đầu kỳ vào batch nháp; chỉ manager |
| GET | `opening-balances/{id}` | Xem batch, dòng CSV, hash nguồn và tổng từng SKU |
| POST | `opening-balances/{id}/reconcile` | So hash file, số dòng và tổng SKU với báo cáo độc lập |
| POST | `opening-balances/{id}/post` | Ghi toàn bộ batch đã đối soát một lần vào ledger của kho sạch |
| POST | `opening-balances/{id}/cancel` | Hủy batch chưa post; batch đã post phải sửa bằng giao dịch mới |
| GET / POST | `receipts` | Danh sách / tạo chứng từ nháp |
| GET | `receipts/{uuid}` | Chi tiết chứng từ |
| POST | `receipts/{uuid}/post` | Ghi nhận hàng tại receiving |
| POST | `transfers` | Putaway, bin → bin, bin ↔ transit trong cùng kho |
| POST | `adjustments` | Điều chỉnh tăng/giảm có lý do |
| POST | `counts` | Ghi số đếm, tự tính chênh lệch và kiểm tra revision |
| POST | `reservations` | Giữ hàng cho tham chiếu đơn, tạo tác vụ chờ |
| POST | `reservations/{uuid}/release` | Giải phóng toàn bộ giữ hàng và hủy tác vụ chờ |
| GET | `holds` | Giữ hàng và trạng thái tác vụ chờ |
| GET | `balances` | Số dư chi tiết; lọc `skuId`, `binId`, `locationId` |
| GET | `summary` | Tổng theo SKU toàn kho và phân rã bin/receiving/transit; lọc `skuId` |
| GET | `ledger` | Lịch sử theo thứ tự ghi; lọc `skuId`, `binId`, `locationId` |
| GET | `transactions/{uuid}` | Toàn bộ dòng của một giao dịch, người ghi và chứng từ liên quan |
| GET | `reconcile` | So số dư với tổng ledger và tổng giữ hàng đang hiệu lực; không tự sửa dữ liệu |
| PATCH | `bins/{id}/status` | Đổi trạng thái bin, có lý do |
| POST | `bins/{id}/archive` | Lưu trữ bin trống, có lý do |
| GET | `bins/{id}/events` | Lịch sử trạng thái/lưu trữ bin |

`balances`, `ledger`, `receipts`, `holds`, `bins/{id}/events` dùng `limit` (1–200, mặc định 100) và `offset` (mặc định 0). `summary` luôn tính **toàn kho**, không tính tổng trên một trang số dư. Số dư sau từng dòng ledger là theo SKU/vị trí của dòng đó, không phải tổng của mọi SKU trong bin.

Lỗi có dạng `{code, message}`. Ghi mới trả 201; replay trả 200. Các lỗi nghiệp vụ tiêu biểu: `INSUFFICIENT_STOCK`, `COUNT_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `BIN_IN_USE`, `BLOCKED_BIN`, `ALREADY_POSTED`.

Tồn đầu kỳ dùng file UTF-8 CSV với các cột `bin_code,sku_code,quantity`. File tối đa 10 MB/50.000 dòng; mỗi cặp bin/SKU một dòng, lượng tối đa 6 chữ số thập phân. Batch chỉ được post sau khi manager đối chiếu hash, số dòng và tổng theo SKU với báo cáo độc lập. Chỉ kho pilot chưa có giao dịch tồn nào được nhận batch này. Chi tiết quy trình ở [runbook giai đoạn 6](../PHASE-6-PILOT.md).

## Ví dụ chuỗi nghiệp vụ

Thay các ID bằng giá trị API trả về. SKU/đơn vị tính và bin/kệ công bố được tạo qua API giai đoạn 2.

```jsonc
// POST locations — vị trí nhận hàng
{"kind":"receiving","code":"RECEIVING-01"}

// POST locations — gắn vị trí tồn với bin đã công bố
{"kind":"bin","code":"A-03-2-1","binId":12}

// POST receipts — chứng từ nháp
{"code":"GRN-0001","supplierReference":"SUPPLIER-DOC-001","lines":[{"skuId":5,"quantity":"10.000000"}]}

// POST receipts/{id}/post
{"locationId":1,"idempotencyKey":"receive-GRN-0001"}

// POST transfers — đưa 6 từ receiving vào bin
{"skuId":5,"sourceLocationId":1,"targetLocationId":2,"quantity":"6","reason":"Putaway GRN-0001","reference":"GRN-0001","idempotencyKey":"putaway-GRN-0001-01"}

// POST reservations — giữ 2 cho đơn
{"skuId":5,"locationId":2,"quantity":"2","orderReference":"ORDER-001","idempotencyKey":"reserve-ORDER-001-01"}

// POST counts — số dư vừa mở có revision 2; thực tế đếm được 5
{"skuId":5,"locationId":2,"countedQuantity":"5","expectedRevision":2,"reason":"CC-001: kiểm đếm xác nhận thiếu 1","reference":"CC-001","idempotencyKey":"count-CC-001-01"}
```

Sau chuỗi trên, tổng SKU ở kho là **9**, gồm **4 receiving + 5 bin**. Có **2 giữ cho đơn**, **3 đủ điều kiện xuất** và **7 chưa giữ** (4 trong receiving chưa đủ điều kiện xuất). Ledger của bin giải thích: +6 putaway, giữ 2 không đổi thực có, −1 kiểm kê. `reconcile` trả `consistent: true`.

## Kiểm thử và vận hành

Từ thư mục backend, dùng `.venv` sẵn có:

```cmd
"..\..\.venv\Scripts\python.exe" manage.py test tests
"..\..\.venv\Scripts\python.exe" tests\smoke_inventory_http.py
```

HTTP smoke test tạo cơ sở dữ liệu SQLite tạm, user giả, server loopback tạm; kiểm tra login/CSRF và chuỗi nghiệp vụ, sau đó tự dọn. Không tạo tồn trong dữ liệu thật.

Đã kiểm thử trên SQLite local. PostgreSQL, tải thực tế, backup/restore triển khai và HTTPS cần nghiệm thu riêng trước vận hành nhiều máy. Luồng giữ hàng/tác vụ chờ là nền cho bước xử lý đơn sau này; chưa có nghiệp vụ thực thi pick, đóng gói, giao hàng, kiểm kê theo chiến dịch hay phê duyệt nhiều cấp.

# Kịch bản Báo cáo & Demo Hệ thống OMS–WMS (12 phút)

> [!IMPORTANT]
> **Nguyên tắc bám sát yêu cầu giảng viên:** Trình bày đúng **12 phút**, đi thẳng vào **những gì hệ thống đã xây dựng và thao tác demo trực tiếp** (không nói lan man lý thuyết "vì sao / hiệu quả"). Cấu trúc **hình cây**: lấy màn hình **`Tổng quan` của Manager** làm gốc, rồi từ từng widget / nhánh trên `Tổng quan` rẽ sang toàn bộ chức năng.

---

## 1. Sơ đồ rẽ nhánh từ màn hình `Tổng quan` (Hub & Spoke)

```mermaid
flowchart LR
    ROOT["GỐC: Màn hình Tổng quan (Manager)<br/>4 Widget trung tâm + Huy hiệu cảnh báo"]

    ROOT -->|"Nhánh 1 (01:30 - 03:30)<br/>Widget Đơn hàng & Đang xử lý"| B1["Mock Sales Channels → Đơn hàng<br/>• 3 sàn (Shopee/Lazada/TikTok)<br/>• Webhook ký HMAC-SHA256<br/>• Tự tính ATP, tự cấp phát & tự chia NV<br/>• Case lỗi: thiếu tồn / SKU chưa ánh xạ / trùng đơn"]

    ROOT -->|"Nhánh 2 (03:30 - 06:30)<br/>Widget Tồn thực tế / ATP"| B2["Tồn kho → Sơ đồ kho<br/>• Hệ thống tự đề xuất Safety / ROP / ATP<br/>• Manager chỉ phê duyệt (lẻ & hàng loạt)<br/>• Sơ đồ 2 khu thời trang, mở/đóng ô kệ<br/>• ABC Slotting chủ động + định kỳ tuần<br/>• Luật tách khu chống để chung"]

    ROOT -->|"Nhánh 3 (06:30 - 09:30)<br/>Luồng thực thi tại kho"| B3["Máy PDA Nhân viên (/staff/)<br/>• Đăng nhập từng NV (Minh / Lan / Huy)<br/>• Chỉ thấy & xử lý đơn của riêng mình<br/>• Chỉ sẵn ô kệ + xác nhận 1 chạm<br/>• 4 bước: Lấy hàng → Đóng gói → In tem QR → Xuất kho<br/>• Báo thiếu hàng trên từng đơn"]

    ROOT -->|"Nhánh 4 (09:30 - 11:30)<br/>Widget Cần xử lý & Huy hiệu cam"| B4["Vận chuyển → Báo cáo & Đối soát<br/>• Hoàn hàng / Thất lạc (Maker–Checker)<br/>• Nhân viên QC → Manager duyệt → Sổ cái<br/>• Đối soát tồn 3 sàn & thử lỗi 500 retry<br/>• Sổ cái bất biến (reconcile) & Mega Sale"]

    B4 -->|"Chốt (11:30 - 12:00)"| END["Quay lại Tổng quan<br/>Số liệu cập nhật tức thì (Realtime SSE)"]
```

---

## 2. Phân bổ thời gian chuẩn 12 phút

| Mốc giờ | Thời lượng | Phần / Nhánh | Màn hình hiển thị | Điểm nhấn cần chứng minh |
|---|---:|---|---|---|
| `00:00 – 01:30` | `1p30` | **Mở đầu tại GỐC (`Tổng quan`)** | Manager `/` (`Tổng quan`) | Giới thiệu 2 giao diện (Manager + Staff PDA), 17 SKU quần áo thời trang, đọc 4 khối điều phối trên `Tổng quan`. |
| `01:30 – 03:30` | `2p00` | **Nhánh 1: Đơn hàng & 3 Sàn TMĐT** | Mock Sales Channels + Tab `Đơn hàng` | Gửi đơn thật từ Shopee/Lazada/TikTok qua HMAC webhook; chứng minh kiểm tra ATP tức thì + chặn đơn lỗi (trùng, quá tồn, chưa ánh xạ SKU). |
| `03:30 – 05:00` | `1p30` | **Nhánh 2A: Tồn kho (ATP / IP / ROP)** | Tab `Tồn kho` | Công thức `ATP`, `IP`, `ROP`; hệ thống tự tính & đề xuất chính sách tồn kho, Manager chỉ bấm **Phê duyệt** (lẻ / hàng loạt). |
| `05:00 – 06:30` | `1p30` | **Nhánh 2B: Sơ đồ kho & ABC Slotting** | Tab `Sơ đồ kho` | Bấm xem chi tiết ô kệ, mở/đóng ô `+`, chạy **Tối ưu ABC chủ động** + bật **lịch tự động hằng tuần**, nhắc luật tách khu chống để chung. |
| `06:30 – 09:30` | `3p00` | **Nhánh 3: Máy PDA Nhân viên (`/staff/`)** | Staff PDA `/staff/` | Đăng nhập `Huy` (chỉ thấy đơn của Huy), đổi sang `Lan` (chỉ thấy đơn của Lan); chạy trọn **4 bước Lấy hàng → Đóng gói → In tem QR → Xuất kho** + **Báo thiếu hàng**. |
| `09:30 – 11:30` | `2p00` | **Nhánh 4: Vận chuyển & Báo cáo** | Tab `Vận chuyển` + Tab `Báo cáo` | Hoàn hàng / Thất lạc theo **Maker–Checker** (NV chấm QC → Manager duyệt → ghi Sổ cái); đối soát 3 sàn, thử `ALWAYS_500` retry backoff & kiểm tra `reconcile`. |
| `11:30 – 12:00` | `0p30` | **Chốt tại GỐC (`Tổng quan`)** | Manager `/` (`Tổng quan`) | Quay về `Tổng quan` cho thấy toàn bộ KPI, tồn kho, trạng thái đơn, cảnh báo đã tự đồng bộ realtime → Kết thúc & mời Q&A. |

---

## 3. Checklist chuẩn bị 2 phút trước khi lên thuyết trình

> [!TIP]
> Mở sẵn **2 cửa sổ cạnh nhau** (hoặc 2 tab trình duyệt dễ bấm `Ctrl + Tab`):
> 1. **Tab 1 — OMS–WMS Manager** (`/`): đang ở màn hình **`Tổng quan`**, kho **Ho Chi Minh (`hcm`)**.
> 2. **Tab 2 — Mock Sales Channels**: đã đặt sẵn `Target Base URL` trỏ về OMS–WMS (`http://127.0.0.1:8000/api/v1`), cả 3 sàn ở chế độ `OFF (Normal)`.
> 3. **Tab 3 — OMS–WMS Staff PDA** (`/staff/`): để sẵn ở màn hình chọn nhân viên (`Minh`, `Lan`, `Huy`).
>
> *Mẹo: Đảm bảo trong kho HCM đã có tồn đầu kỳ (`SKU-001`..`SKU-017`) và ít nhất 1 đơn ở trạng thái `Cần lấy hàng` (ví dụ `TI-C-000002` của Huy) để demo mượt trọn 4 bước trên PDA.*

---

## 4. Kịch bản chi tiết từng phút (Lời thoại + Thao tác bấm)

### PHẦN GỐC (`00:00 – 01:30`): Màn hình `Tổng quan` — Trung tâm điều phối

- **Thao tác trên màn hình:**
  - Đứng yên tại màn hình **`Tổng quan`** của Manager. Rê chuột lần lượt qua:
    1. Thanh menu trái (`Tổng quan`, `Đơn hàng`, `Tồn kho`, `Sơ đồ kho`, `Vận chuyển`, `Báo cáo`, nút `Máy quét PDA nhân viên` ở đáy + các **huy hiệu tròn màu vàng cam** hiện số việc cần xử lý).
    2. Widget **`Đơn hàng & Đang xử lý`** (trên trái).
    3. Widget **`Tồn thực tế / Đang giữ / ATP khả dụng ròng`** (trên phải).
    4. Widget **`Luồng trạng thái đơn`** (dưới trái) & Widget **`Cần xử lý`** (dưới phải).

- **Lời thoại gợi ý:**
  > "Chào thầy/cô và các bạn. Nhóm em xây dựng hệ thống **OMS–WMS cho kho hàng thời trang quần áo đa kênh** gồm 2 giao diện thực tế: **Trang Quản lý (Manager)** cho quản lý kho và **Ứng dụng PDA (`/staff/`)** cho nhân viên thao tác tại hiện trường, kết nối với công cụ **Mock Sales Channels** giả lập 3 sàn Shopee, Lazada, TikTok Shop.
  >
  > Toàn bộ vận hành bắt đầu từ màn hình **`Tổng quan`** này. Trên đây có đúng **4 khối điều phối trung tâm** và em sẽ đi theo từng nhánh từ 4 khối này:
  > - **Nhánh 1** từ khối **`Đơn hàng & Đang xử lý`**: đơn hàng tự đổ từ 3 sàn về và hệ thống tự kiểm tra tồn khả dụng.
  > - **Nhánh 2** từ khối **`Tồn thực tế / ATP`**: quản lý tồn kho, đề xuất đặt hàng lại và tối ưu vị trí kệ trên Sơ đồ kho.
  > - **Nhánh 3** là nút **`Máy quét PDA nhân viên`**: nơi từng nhân viên kho đăng nhập máy riêng để xử lý trọn 4 bước từ lấy hàng đến xuất kho.
  > - **Nhánh 4** từ khối **`Cần xử lý`** và các **huy hiệu số màu cam** trên menu: xử lý ngoại lệ, hoàn hàng / thất lạc, duyệt kiểm kê và đối soát sổ cái."

---

### NHÁNH 1 (`01:30 – 03:30`): Từ Widget `Đơn hàng` → Mock Sales Channels & Luồng tiếp nhận đơn

- **Thao tác trên màn hình:**
  1. Từ `Tổng quan`, bấm **`Theo dõi đơn →`** (hoặc tab **`Đơn hàng`**) để cho xem danh sách đơn hiện có (chỉ có các trạng thái vận hành thực tế, không có đơn nháp; nút **Import CSV/XLSX** nằm ở vai trò phụ vì đơn chủ yếu về tự động).
  2. Chuyển sang **Tab Mock Sales Channels**:
     - Chọn **Channel A (Shopee Sim)** → bấm **`New Order`** → chỉ dòng log xanh **`201 ACCEPTED`** trên Event Log.
     - Bấm thử nhanh **2 kịch bản ngoại lệ** ở khu `Exception Scenarios`:
       - **`Order Above Stock`** (đặt 99,999 cái) → hiện đỏ **`ALLOCATION_FAILED`** (chặn bán vượt tồn).
       - **`Unmapped SKU`** (mã quần áo chưa ánh xạ) → hiện vàng **`REJECTED (SKU not mapped)`** (đẩy vào hàng chờ xử lý ngoại lệ thay vì tạo đơn sai).
  3. Quay lại **Tab `Đơn hàng`** trên Manager: đơn mới vừa gửi từ Shopee đã tự xuất hiện, tự chuyển thẳng sang trạng thái **`Đã cấp phát`**, giữ tồn (Reserved) và tự chia cho 1 nhân viên kho.

- **Lời thoại gợi ý:**
  > "Đi vào **Nhánh 1 — Đơn hàng**. Vì hệ thống phục vụ thương mại điện tử đa kênh, đơn hàng không nhập tay mà đổ tự động qua **Webhook có ký bảo mật HMAC-SHA256** từ 3 sàn. Chức năng import file CSV/Excel vẫn có nhưng đặt ở vị trí phụ cho trường hợp cần nạp bổ sung.
  >
  > Bây giờ em gửi 1 đơn quần áo từ **Shopee** qua công cụ mô phỏng *(bấm New Order)*. Hệ thống trả về **`ACCEPTED`**: ngay lập tức kiểm tra tồn ATP, trừ tồn khả dụng sang đang giữ, và tự động chỉ định cho 1 nhân viên kho phụ trách.
  >
  > Nếu sàn gửi đơn vượt quá tồn kho *(bấm Order Above Stock)*, hệ thống chặn ngay với mã **`ALLOCATION_FAILED`** chống bán âm kho. Nếu sàn gửi mã SKU lạ chưa ánh xạ *(bấm Unmapped SKU)*, hệ thống từ chối và giữ lại để quản lý xử lý ngoại lệ. Quay lại tab **`Đơn hàng`**, đơn vừa gửi đã xuất hiện tức thì."

---

### NHÁNH 2A (`03:30 – 05:00`): Từ Widget `Tồn thực tế / ATP` → Tab `Tồn kho` (Đề xuất ATP / IP / ROP tự động)

- **Thao tác trên màn hình:**
  1. Quay sang tab **`Tồn kho`**: chỉ 4 KPI đầu trang (`SKU hoạt động: 17`, `Tồn thực tế`, `Đang giữ`, `ATP khả dụng ròng`) và bảng **17 SKU quần áo thời trang** (`SKU-001`..`SKU-017`).
  2. Mở mục **Chính sách tồn kho / Đề xuất đặt hàng lại**:
     - Bấm vào nút **Duyệt / Áp dụng đề xuất** trên 1 mã SKU (hoặc nút **Áp dụng hàng loạt cho nhiều SKU**).
     - Chỉ rõ khung **Hệ thống đề xuất** (Tồn dự phòng Safety Stock, Điểm đặt hàng lại ROP, Tồn mục tiêu, ATP dự kiến) được tính tự động từ dữ liệu kho + Lead time + Mức phục vụ SL — Manager chỉ cần xem và bấm **Phê duyệt & Lưu**.

- **Lời thoại gợi ý:**
  > "Rẽ sang **Nhánh 2 — Tồn kho**, bắt nguồn từ khối **Tồn thực tế & ATP** trên `Tổng quan`. Toàn bộ 17 SKU thời trang được theo dõi theo 3 lớp: **Tồn thực tế (On-hand)**, **Đang giữ cho đơn (Reserved)** và **ATP khả dụng ròng** (`ATP = max(0, Sellable - Reserved - Safety Stock)`).
  >
  > Điểm nhóm em làm kỹ ở phần này là **Manager không phải ngồi tính tay** các ngưỡng tồn kho. Hệ thống tự phân tích tốc độ bán, thời gian giao hàng (Lead time) và mức phục vụ (Service Level) để tính ra **Vị thế tồn kho (IP)**, **Tồn dự phòng (Safety)** và **Điểm đặt hàng lại (ROP)**. Manager chỉ đóng vai trò người ra quyết định: xem bảng đề xuất và bấm **Phê duyệt** cho từng mã hoặc **Áp dụng hàng loạt** khi danh mục có hàng trăm SKU."

---

### NHÁNH 2B (`05:00 – 06:30`): Từ `Tồn kho` → Tab `Sơ đồ kho` (Bản đồ trực quan, ABC Slotting & Tách khu)

- **Thao tác trên màn hình:**
  1. Bấm sang tab **`Sơ đồ kho`**:
     - Chỉ 2 khu vực trực quan trên bản đồ: **`ZONE-A · Thời trang — Áo & Áo khoác`** (`RACK-01..04`) và **`ZONE-B · Thời trang — Quần & Váy`** (`RACK-05..08`), cùng 3 cửa phân màu tách biệt hoàn toàn: `IN-01` (nhập), `STAGE-01` (tập kết), `OUT-01` (xuất).
     - Bấm vào **1 ô kệ đang có hàng** (ví dụ `GF-ZA-A01-R01-L01-P01`): panel bên phải bật ra hiển thị chi tiết tồn thực tế, đang giữ, ATP và danh sách SKU trong ô.
     - Chỉ các nút **`+`** trên kệ để **mở thêm ô mới** khi kho đông hàng, và nút **`Đóng ô trống`** để thu gọn lại.
  2. Chuyển chế độ hiển thị sang **`Phân lớp ABC`**:
     - Giải thích trước khi tối ưu các ô để màu trắng sạch (không gán bừa A/B/C).
     - Bấm nút **Tối ưu phân lớp ABC (Chủ động)** → các ô kệ lập tức được sắp xếp & tô màu **Xanh lá (Nhóm A — bán chạy, dồn ra dãy gần cửa `OUT-01`)**, **Xanh dương (Nhóm B)**, **Cam (Nhóm C — dãy sâu)**.
     - Chỉ thêm phần **Tối ưu thụ động (Định kỳ hằng tuần)**: Manager bật công tắc chọn ngày/giờ (ví dụ Chủ nhật 02:00) để hệ thống tự tối ưu ngoài giờ cao điểm.
     - Nhắc nhanh **luật tách khu (Segregation)**: hệ thống có ma trận cấm để chung nhóm hàng kỵ nhau (ví dụ Thực phẩm vs Điện tử vs Hóa chất — nếu chuyển nhầm sẽ chặn `409 STORAGE_CONFLICT`).

- **Lời thoại gợi ý:**
  > "Tồn kho trên bảng được kết nối trực tiếp sang **`Sơ đồ kho`** theo thời gian thực. Bản đồ chia rõ khu **Áo & Áo khoác (`ZONE-A`)** và **Quần & Váy (`ZONE-B`)**; bấm vào bất kỳ ô kệ nào sẽ thấy ngay tồn kho và SKU bên trong. Trên mỗi dãy kệ có nút **`+`** để mở thêm ô khi mở rộng sức chứa và nút **Đóng ô trống**.
  >
  > Về **ABC Slotting**, hệ thống hỗ trợ **2 chế độ**: **Chủ động** cho Manager bấm khi chuẩn bị các đợt Sale/Lễ *(bấm Tối ưu chủ động)* — ngay lập tức thuật toán gom hàng nhóm A bán chạy nhất ra dãy gần cửa xuất `OUT-01` nhất và tô màu phân lớp `A / B / C`; và **Thụ động** tự chạy định kỳ mỗi tuần để không làm xáo trộn nhân viên lúc cao điểm. Ngoài ra thuật toán còn kèm **luật chống để chung nhóm hàng kỵ nhau** (như Thực phẩm, Hóa chất, Điện tử) để bảo vệ an toàn kho."

---

### NHÁNH 3 (`06:30 – 09:30`): Máy PDA Nhân viên (`/staff/`) — Cô lập theo từng người & Trọn 4 bước

> [!NOTE]
> Đây là nhánh demo tạo ấn tượng mạnh nhất vì cho thấy sự đồng bộ 2 chiều giữa **Nhân viên kho** và **Quản lý**.

- **Thao tác trên màn hình:**
  1. Bấm nút **`Máy quét PDA nhân viên`** ở góc dưới sidebar (hoặc mở **Tab 3 `/staff/`**).
  2. Màn hình hiện **`CHẾ ĐỘ MÁY PDA CÁ NHÂN`** (3 nhân viên: `Minh (NV Kho 1)`, `Lan (NV Kho 2)`, `Huy (NV Kho 3)`):
     - Bấm chọn **`Huy (NV Kho 3)`** → chỉ thanh xanh trên đầu: *`Huy (NV Kho 3) · Nhân viên kho — chỉ hiển thị & thao tác trên các đơn hàng hệ thống phân công riêng cho bạn`*.
     - Chứng minh: **Huy chỉ thấy đúng các đơn của Huy** (không thấy đơn của Minh hay Lan, không có dropdown chọn nhân viên thủ công vì hệ thống đã tự chia đều tải).
     - Bấm thử **`Đổi → Lan`** 3 giây để giảng viên thấy màn hình đổi sang đúng danh sách đơn riêng của Lan, rồi bấm **`Đổi → Huy`** quay lại.
  3. Trên 1 đơn của Huy (ví dụ `TI-C-000002` đang ở bước 1):
     - **Bước 1 — Lấy hàng (`Pick`)**: bấm **`Xem & Xác nhận →`** → chỉ khung xanh nổi bật **hệ thống chỉ sẵn chính xác ô kệ (`GF-ZA-...`), mã SKU và số lượng**, khu tập kết `STAGE-01` chọn sẵn → nhân viên chỉ đến lấy và bấm **`✓ Xác nhận đã lấy xong`** (1 chạm; có mục `Quét mã Camera` tùy chọn dùng thuần JS chạy trên cả điện thoại). *Lặp cho các dòng còn lại của đơn (hoặc chuyển sang đơn `LA-B-000001` đã lấy xong để tiết kiệm thời gian).*
     - **Bước 2 — Đóng gói (`Pack`)**: đơn tự chuyển sang **`Đóng gói (Pack) →`** → nhập số kiện `1` → bấm **`✓ Xác nhận đã đóng gói`**.
     - **Bước 3 — In tem vận chuyển (`Label`)**: màn hình tự sinh **tem nhiệt vận chuyển** (ĐVVC, mã vận đơn, **mã QR quét được**, người nhận, bảng SKU) → chỉ nút **`🖨 In tem (Print)`** → bấm **`Tiếp tục: Xuất kho (Bước 4) →`**.
     - **Bước 4 — Xuất kho (`Dispatch`)**: bấm **`🚚 Xác nhận đã xuất kho`** → 4 bước trên thanh tiến độ chuyển xanh toàn bộ (`✓ Đã xuất kho`).
  4. Chỉ thêm nút **`Báo thiếu hàng`** ngay trên thẻ đơn hàng (bấm mở form cho xem: chọn ô kệ bị thiếu, nhập số thực tế kiểm đếm trên kệ, gửi thẳng lên mục **`Cần xử lý`** của Manager) và tab **`Hoàn / Thất lạc & QC`** để nhân viên lập phiếu hoàn/thất lạc + chấm QC.

- **Lời thoại gợi ý:**
  > "Từ khâu cấp phát đơn, em chuyển sang **Nhánh 3 — Ứng dụng PDA dành cho Nhân viên kho (`/staff/`)**. Thay vì để nhân viên thấy tràn lan đơn của cả kho hay phải chọn người thủ công, hệ thống **tự động chia trọn đơn theo cân bằng tải** và mô phỏng đúng thiết bị cá nhân: khi **`Huy`** đăng nhập *(bấm Huy)*, Huy **chỉ thấy và xử lý đúng các đơn giao cho Huy**; chuyển sang máy của **`Lan`** *(bấm Đổi → Lan)* sẽ chỉ thấy đơn của Lan, và backend chặn `403` nếu thao tác nhầm đơn người khác.
  >
  > Khi xử lý 1 đơn, nhân viên đi trọn **4 bước đồng bộ trực tiếp với màn hình Quản lý**:
  > - **Bước 1 — Lấy hàng:** Hệ thống chỉ rõ **đến đúng ô kệ nào, lấy mã quần áo nào, số lượng bao nhiêu** để đảm bảo đúng tồn trên kệ; nhân viên chỉ cần lấy và bấm **Xác nhận 1 chạm** (có kèm tùy chọn quét mã vạch bằng Camera điện thoại). Nếu trên kệ thiếu hàng thực tế, mỗi đơn đều có nút **`Báo thiếu hàng`** gửi thẳng phiếu đối soát lên Quản lý.
  > - **Bước 2 — Đóng gói:** Lấy đủ hàng, đơn tự chuyển sang **Đóng gói**, nhập số kiện và xác nhận *(bấm Xác nhận đã đóng gói)*.
  > - **Bước 3 — In tem:** Hệ thống tự sinh **tem vận chuyển kèm mã vận đơn và mã QR** theo đúng sàn, hỗ trợ in tem nhiệt trực tiếp *(chỉ mẫu tem QR)*.
  > - **Bước 4 — Xuất kho:** Bấm **Xác nhận đã xuất kho** *(bấm)* — hàng chính thức trừ tồn thực tế, lập phiếu xuất kho bất biến và đồng bộ trạng thái ngay lập tức."

---

### NHÁNH 4 (`09:30 – 11:30`): Từ Widget `Cần xử lý` & Huy hiệu cam → Tab `Vận chuyển` & `Báo cáo`

- **Thao tác trên màn hình:**
  1. Bấm **`Trang quản lý`** ở góc phải header PDA (hệ thống tự khôi phục phiên `Walkthrough Manager`).
  2. Vào tab **`Vận chuyển`**:
     - Tab con **`Vận đơn`**: chỉ đơn vừa xuất kho từ PDA đã nhảy ngay sang **`Đã xuất giao`** kèm mã vận đơn & ĐVVC (các trạng thái trung gian đã được gom gọn thành **`Đang xử lý`**).
     - Tab con **`Hoàn hàng & Thất lạc`**: giải thích luồng **Maker–Checker** đã làm: Nhân viên ghi nhận hoàn/thất lạc và chấm QC (Nhập lại kho / Hư hỏng / Thất lạc) trên PDA → Quản lý nhìn rõ **lý do hoàn/thất lạc** ở đây và bấm **Duyệt** → tự động ghi nhận vào tab **`Sổ cái đã duyệt`** để truy vết lịch sử.
  3. Vào tab **`Báo cáo`**:
     - **`Sàn TMĐT & Đồng bộ`**: chỉ bảng **51 ánh xạ SKU** (17 mẫu quần áo × 3 sàn) đối chiếu ATP giữa kho và sàn.
     - *(Tùy thời gian còn dư ~30 giây)*: qua Mock Sales Channels chuyển Channel A sang `ALWAYS_500`, rồi chỉ cơ chế **Outbox retry backoff (1s → 2s → 4s → 8s → 16s)** đảm bảo không mất đồng bộ khi sàn lỗi.
     - **`Sổ cái & Đối soát`**: bấm kiểm tra **`Đối soát (Reconcile)`** → chứng minh tồn kho hiển thị khớp 100% với tổng các bút toán sổ cái bất biến (`consistent: true`, `0` sai lệch). Chỉ thêm tab **`Mô phỏng Mega Sale`** kiểm thử tải cao.

- **Lời thoại gợi ý:**
  > "Bấm **`Trang quản lý`** quay lại màn hình Manager để đi vào **Nhánh 4 — Vận chuyển & Báo cáo**, tương ứng với khối **`Cần xử lý`** và các huy hiệu cảnh báo cam.
  >
  > Ở tab **`Vận chuyển`**, đơn Huy vừa thao tác trên PDA đã tự nhảy sang **`Đã xuất giao`** kèm mã vận đơn. Còn với **Hoàn hàng & Hàng thất lạc**, nhóm em áp dụng cơ chế kiểm soát **Maker–Checker**: nhân viên kiểm hàng & chấm QC trên máy PDA, còn Quản lý xem rõ lý do và là người phê duyệt cuối cùng; sau khi duyệt sẽ tự ghi vào **Sổ cái đã duyệt** để lưu vết minh bạch.
  >
  > Cuối cùng ở tab **`Báo cáo`**, Quản lý theo dõi đối soát tồn ATP với cả 3 sàn thương mại điện tử qua 51 ánh xạ SKU (có hàng đợi Outbox tự động thử lại khi sàn lỗi 500), chạy **Mô phỏng Mega Sale**, và kiểm tra **Đối soát sổ cái (`Reconcile`)** đảm bảo số dư tồn kho khớp 100% với lịch sử giao dịch bất biến."

---

### CHỐT (`11:30 – 12:00`): Quay về GỐC (`Tổng quan`)

- **Thao tác trên màn hình:**
  - Bấm về lại tab **`Tổng quan`**: chỉ rõ các con số vừa thay đổi tức thì (`Đã xuất giao` tăng thêm, `Tồn thực tế` trừ đúng số lượng đã xuất, thanh tiến độ đơn hàng cập nhật realtime).

- **Lời thoại gợi ý:**
  > "Quay lại màn hình **`Tổng quan`**, toàn bộ số liệu đơn hàng, tồn thực tế, ATP và cảnh báo cần xử lý đã tự động cập nhật xuyên suốt từ lúc sàn gửi đơn, nhân viên lấy–đóng–in tem–xuất kho cho đến ghi nhận sổ cái. Phần báo cáo và demo của nhóm em xin kết thúc tại đây, rất mong nhận được câu hỏi và góp ý từ thầy/cô!"

---

## 5. Gợi ý phân vai nếu thuyết trình nhóm (2–3 người)

- **Thành viên 1 (`00:00 – 03:30` & `11:30 – 12:00`)**: Dẫn nhập tại **`Tổng quan`**, demo **Mock Sales Channels → Đơn hàng** và chốt bài tại `Tổng quan`.
- **Thành viên 2 (`03:30 – 06:30`)**: Demo **`Tồn kho` (ATP/IP/ROP tự đề xuất)** và **`Sơ đồ kho` (ABC Slotting chủ động/thụ động + Tách khu)**.
- **Thành viên 3 (`06:30 – 11:30`)**: Demo **`Máy PDA Nhân viên` (cô lập từng người, 4 bước + Báo thiếu hàng)**, **`Vận chuyển` (Maker–Checker)** và **`Báo cáo / Đối soát sổ cái`**.

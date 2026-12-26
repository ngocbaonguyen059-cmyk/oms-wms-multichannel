# Hướng dẫn nhanh nộp đủ 5 cột vào file Excel tổng hợp cho thầy

Thư mục **`Nộp lên excel/`** đã được **cập nhật đồng bộ ngày 26/12/2026** theo phiên bản mới nhất của hệ thống **OMS–WMS Thời trang (17 SKU quần áo)**, **Máy PDA Nhân viên (`/staff/`)** và **Mock Sales Channels (`mock-sales-channels/`)**:

1. **`01_Drive_Bao_Cao/` (`drive bao cao` — Đã cập nhật sẵn kịch bản 12 phút mới nhất)**
   - Upload toàn bộ thư mục này lên Google Drive, bật quyền *Bất kỳ ai có đường liên kết đều có thể xem*, rồi copy link dán vào Excel.
   - Đã chép sẵn bản **`Kich_Ban_Bao_Cao_Demo_12_Phut_OMS_WMS.docx`** (mới nhất, bám sát luồng `Tổng quan` làm gốc → 4 nhánh, Staff PDA 4 bước tô xanh + In tem QR + Xuất kho + Cất kệ + Sơ đồ kho ABC + Kiểm kê định kỳ + Hoàn/Hủy, Hàng thất lạc thẳng Manager, Sổ cái real-time có bộ lọc).
   - *Lưu ý:* Kiểm tra & điền tên môn học, tên giảng viên và tên thành viên ở trang bìa file `Bao_Cao_Tong_Quan_Du_An_OMS_WMS.docx` trước khi upload.

2. **`02_Git_Code/` (`git: code` — Cần bạn push lên GitHub của nhóm)**
   - Làm theo 4 lệnh trong `02_Git_Code/HUONG_DAN_DAY_CODE_LEN_GITHUB.md` để đẩy toàn bộ mã nguồn `OMS-WMS` (bao gồm cả backend Django, frontend Manager, `/staff/` PDA và công cụ `mock-sales-channels/`) lên GitHub rồi dán link vào Excel.

3. **`03_Dataset/` (`link dataset` — Đã đồng bộ 100% sang 17 SKU thời trang)**
   - Đã xóa sạch toàn bộ dữ liệu cũ không phải quần áo (bình giữ nhiệt, cáp sạc, nước đóng chai, khẩu trang…) và cập nhật đồng bộ:
     - `dataset_ton_kho_mau.csv` (17 SKU thời trang + ô kệ HCM thật `GF-ZA-...` / `GF-ZB-...`)
     - `opening-stock-template.csv` (17 dòng chuẩn nhập tồn đầu kỳ theo đúng format `bin_code,sku_code,quantity`)
     - `dataset_don_hang_ban_le.csv` & `dataset_don_hang_ban_le.xlsx` (8 đơn hàng thời trang mẫu cho chức năng Import CSV/Excel)
     - `dataset_webhook_3_san.json` (payload webhook ký HMAC mẫu cho 3 sàn `CH-A / CH-B / CH-C` theo đúng contract của Mock Sales Channels)
     - `benchmark_nfr_results.json` (kết quả đo thực tế NFR)
   - Upload lên Google Drive lấy link riêng hoặc dẫn thẳng link thư mục `Nộp lên excel/03_Dataset` trên GitHub.

4. **`04_Deploy_URL_Diem_Cong/` (`link url` — Tùy chọn, Điểm cộng)**
   - Đã có sẵn `Dockerfile` + `render.yaml` để deploy 24/7 miễn phí trên Render Blueprint (không nên dán link `trycloudflare.com` vào file Excel vì link Cloudflare chỉ hoạt động khi máy tính đang bật).
   - Đã cập nhật thêm danh sách tài khoản demo **Manager + 3 Nhân viên kho (`Minh`, `Lan`, `Huy`)** trong `HUONG_DAN_DEPLOY_RENDER.md`.

5. **`05_Overleaf_Paper_Diem_Cong/` (`link overleaf` — Tùy chọn, Điểm cộng)**
   - Đã đóng gói sẵn **`OMS_WMS_Overleaf_Paper.zip`** (chuẩn IEEEtran). Vào Overleaf → *Upload Project* → chọn file `.zip` → điền tên thành viên → *Share* lấy link dán vào Excel.

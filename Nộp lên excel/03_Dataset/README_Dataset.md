# Bộ Dataset & Dữ liệu Kiểm thử Hệ thống OMS–WMS Thời trang

> Cập nhật đồng bộ ngày **26/12/2026**: 100% danh mục **17 SKU quần áo thời trang (`SKU-001` → `SKU-017`)**, khớp trực tiếp với kho **TP.HCM (`hcm`)** và **Mock Sales Channels (`CH-A / CH-B / CH-C`)**.

| Tên tệp | Định dạng | Mục đích sử dụng |
|---|---|---|
| `dataset_ton_kho_mau.csv` | CSV (UTF-8) | Toàn bộ 17 SKU thời trang, mã ô kệ thật trên sơ đồ kho HCM (`GF-ZA-...` / `GF-ZB-...`), tồn đầu kỳ `300 EA/SKU` và tham số chính sách tồn kho (`safety_buffer`, `reorder_point`, `target_stock`, `lead_time_days`). |
| `opening-stock-template.csv` | CSV (UTF-8) | Biểu mẫu chuẩn nạp tồn đầu kỳ (`bin_code,sku_code,quantity`) cho đủ 17 SKU thời trang. |
| `dataset_don_hang_ban_le.csv` | CSV (UTF-8) | 8 đơn hàng thời trang mẫu (đa SKU, `express` & `standard`) dùng cho chức năng **Import CSV/Excel** trên trang Quản lý. |
| `dataset_don_hang_ban_le.xlsx` | Excel (.xlsx) | Bản Excel tương ứng của bộ 8 đơn hàng thời trang mẫu để tải trực tiếp lên web app. |
| `dataset_webhook_3_san.json` | JSON | Payload Webhook mẫu cho 3 sàn **Shopee (`CH-A`), Lazada (`CH-B`), TikTok Shop (`CH-C`)** bám đúng `mock-sales-channels/src/contract.ts` (đơn mới, hủy đơn, hoàn hàng, cập nhật thanh toán, SKU chưa ánh xạ). |
| `benchmark_nfr_results.json` | JSON | Kết quả đo hiệu năng thực tế chạy từ `backend/tests/benchmark_nfr.py --transactions 200 --workers 8 --json`. |

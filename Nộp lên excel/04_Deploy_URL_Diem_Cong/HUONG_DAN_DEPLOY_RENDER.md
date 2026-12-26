# Hướng dẫn Deploy Web 24/7 Miễn Phí lên Render (Lấy điểm cộng `link url`)

Hệ thống OMS–WMS đã có sẵn `backend/config/frontend_routes.py` nên chỉ cần deploy **1 dịch vụ Django duy nhất** (phục vụ cả Trang Quản lý `/`, Máy PDA Nhân viên `/staff/`, Warehouse Studio `/warehouse-editor/` và toàn bộ REST API).

## Các bước làm trong 5 phút (Miễn phí)
1. Copy 2 file `Dockerfile` và `render.yaml` từ thư mục này ra thư mục gốc `OMS-WMS/` rồi `git add . && git commit && git push` lên GitHub.
2. Đăng nhập tại https://dashboard.render.com (bằng tài khoản GitHub).
3. Chọn **New + → Blueprint** → chọn repository GitHub vừa đẩy.
4. Render sẽ tự đọc `render.yaml`, tạo **PostgreSQL Database miễn phí**, chạy `migrate`, `seed_workspace`, khởi tạo tài khoản Manager demo và cấp link HTTPS dạng `https://oms-wms-multichannel.onrender.com`.
5. Khi trạng thái báo **Live**, đăng nhập thử bằng các tài khoản demo:
   - **Manager (`/`):** `walkthrough@oms.local` / `Walkthrough#2026!`
   - **Nhân viên kho (`/staff/`):**
     - `staff.minh@oms.local` — `Minh (NV Kho 1)` / `StaffDemo2026!`
     - `staff.lan@oms.local` — `Lan (NV Kho 2)` / `StaffDemo2026!`
     - `staff.huy@oms.local` — `Huy (NV Kho 3)` / `StaffDemo2026!`
6. Dán link `https://oms-wms-multichannel.onrender.com` (kèm tài khoản demo trên để thầy chấm) vào cột **`link url`** trong file Excel!

> **Lưu ý quan trọng:** Không nên dán link `trycloudflare.com` vào file Excel vì đường hầm Cloudflare tắt ngay khi máy tính của bạn tắt hoặc đổi mạng. Chỉ dùng link Cloudflare để trình chiếu/test tạm thời:
> - OMS–WMS (tạm thời 26/12/2026): `https://eng-further-territory-citizen.trycloudflare.com`
> - Mock Sales Channels (tạm thời 26/12/2026): `https://flip-fabrics-verde-ping.trycloudflare.com`

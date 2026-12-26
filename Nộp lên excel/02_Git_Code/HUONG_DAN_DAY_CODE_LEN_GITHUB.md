# Hướng dẫn đẩy mã nguồn OMS-WMS lên GitHub (`git: code`)

Hiện tại thư mục `OMS-WMS` chưa khởi tạo Git. Bạn chỉ cần mở **PowerShell** tại thư mục `OMS-WMS` và chạy lần lượt các lệnh sau:

## Bước 1: Tạo repository trống trên GitHub
1. Vào https://github.com/new
2. Đặt tên repo (ví dụ: `oms-wms-multichannel`), chọn **Public** (hoặc Private rồi mời email GitHub của thầy), **không** tích thêm README/.gitignore vì dự án đã có sẵn.
3. Copy đường dẫn repo (dạng `https://github.com/<ten-cua-ban>/oms-wms-multichannel.git`).

## Bước 2: Khởi tạo Git và đẩy code (chạy trong thư mục `OMS-WMS`)
```powershell
cd "d:\Download101\markitdown-main\markitdown-main\OMS-WMS"
git init
git branch -M main

# Kiểm tra danh sách file sẽ được commit (db.sqlite3 và .dev-skip-login đã được .gitignore loại tự động)
git status

git add .
git commit -m "Complete OMS-WMS fashion multichannel system, Staff PDA 4-step workflow, and Mock Sales Channels simulator"
git remote add origin https://github.com/<ten-cua-ban>/oms-wms-multichannel.git
git push -u origin main
```

## Lưu ý bảo mật đã kiểm tra sẵn trong `.gitignore`
- `backend/*.sqlite3*` (không đẩy file database local)
- `backend/.development-secret` (không đẩy secret key phát triển)
- `.dev-skip-login` (không đẩy cờ bỏ qua đăng nhập tạm)
- `node_modules/`, `__pycache__/`, `*.log`

Sau khi `git push` thành công, dán link `https://github.com/<ten-cua-ban>/oms-wms-multichannel` vào cột **`git: code`** trong file Excel của thầy!

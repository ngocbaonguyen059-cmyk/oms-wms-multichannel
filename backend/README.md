# OMS-WMS backend, giai đoạn 1–6

Backend chạy bằng Django trong môi trường Python `.venv` sẵn có của dự án.
Dashboard giao diện cũ, Warehouse Studio, app nhân viên và Django admin dùng
cùng phiên đăng nhập thông qua web server local ở cổng 5173; server chuyển tiếp
các API và tài nguyên admin về Django ở cổng 8000.

Giai đoạn 3 đã thêm backend nhập kho và sổ tồn, hiện có giao diện nhận hàng,
chuyển vị trí, kiểm kê, điều chỉnh và xem ledger trong tab Inventory. Xem
[hướng dẫn inventory](inventory/README.md) cho API và quy tắc số dư.

Giai đoạn 4 bổ sung đơn nhiều dòng, giữ hàng, giao việc lấy, đóng gói, xuất từng phần,
chứng từ xuất và ghi nhận giao hàng. Xem [hướng dẫn orders](orders/README.md) cho
quy tắc xuất/hủy, phân quyền, API và kiểm thử. Các luồng này hiện ở backend.

Giai đoạn 5 bổ sung [app scanner nhân viên và bản đồ tồn trực tiếp](operations/README.md).
App scanner chạy riêng tại `/staff/`, không xuất hiện trong giao diện quản lý.
Tài khoản chỉ có vai trò operator được đưa thẳng tới app này; quản trị viên có
thể cấp thêm vai trò manager hoặc read-only để mở giao diện phù hợp. Yêu cầu khi
mất mạng được giữ trên thiết bị và gửi lại bằng cùng mã lệnh.

Giai đoạn 6 chuẩn bị pilot: tồn đầu kỳ CSV đã đối soát, snapshot ký đầu/cuối ca,
health check, log xoay vòng, sao lưu/kiểm tra/phục hồi và cấu hình staging tách biệt.
Xem [runbook pilot và khôi phục](PHASE-6-PILOT.md) trước khi nạp tồn hoặc chạy song song.

## Mở lần đầu

Nhấp đúp **Launch OMS-WMS.vbs** để chạy giao diện cũ và backend local ẩn ở nền.
Launcher dùng Node.js hiện có và Python trong `.venv` hiện có; không cài lại
Python, không tạo lại môi trường. Khi backend đang dừng, launcher chạy migrate,
khởi tạo danh mục kho mặc định và mở cổng 8000 trước khi mở giao diện tại
http://127.0.0.1:5173/.

Nếu chưa có tài khoản quản trị viên, nhấp đúp **Launch Backend.cmd** một lần để
tạo tài khoản đầu tiên; cửa sổ dòng lệnh sẽ hướng dẫn nhập email, tên và mật
khẩu. Sau đó dùng **Launch OMS-WMS.vbs** để vào giao diện cũ. Giữ cửa sổ Backend
mở nếu bạn muốn dừng hoặc xem log thủ công; đóng tiến trình sẽ dừng dịch vụ.

Môi trường hiện tại đã cài thư viện và tạo cơ sở dữ liệu local. Để cài trên
máy phát triển khác từ thư mục OMS-WMS, dùng môi trường Python của dự án.

```powershell
..\.venv\Scripts\python.exe -m pip install -r backend/requirements.txt
..\.venv\Scripts\python.exe backend/launch_backend.py
```

Launcher khởi tạo ba kho hcm, han và dan trong tổ chức Northline Logistics.
Quản trị viên có thể chỉnh thông tin này trong phần quản trị trước khi sử dụng.
Máy chủ local dùng SQLite, file backend/db.sqlite3.

## Mời nhân viên và phân quyền

1. Đăng nhập tài khoản quản trị, chọn **Staff & access**, hoặc mở /admin/.
2. Trong **Invitations**, chọn **Add**. Điền email, kho và vai trò.
3. Sao chép đường dẫn hiển thị ngay sau khi lưu, gửi cho đúng nhân viên.
4. Nhân viên mở đường dẫn, nhập đúng email, tên và mật khẩu để kích hoạt.
   Với tài khoản đã có, dùng mật khẩu hiện tại để nhận thêm quyền ở kho được mời.
5. Trong **Warehouse memberships**, quản trị viên có thể đổi vai trò, tắt
   **Is active** hoặc dùng thao tác **Revoke selected warehouse access**.

Lời mời hết hạn sau ba ngày, sử dụng một lần và có thể thu hồi. Hệ thống lưu
bản băm token. Quản trị viên tự chuyển đường dẫn mời cho nhân viên.

| Vai trò | Quyền hiện tại |
| --- | --- |
| System administrator | Quản lý người dùng, tổ chức, kho, lời mời và phân quyền trên toàn hệ thống |
| Warehouse manager | Quản lý danh mục, sơ đồ, vị trí, nhập/chuyển/giữ hàng, kiểm kê và điều chỉnh của kho được giao |
| Warehouse operator | Xem kho, sơ đồ công bố và tồn; tạo/post chứng từ, chuyển vị trí, giữ và giải phóng hàng |
| Read only | Xem kho, sơ đồ công bố, danh mục, tồn và lịch sử của kho được giao |

Chi tiết quyền tồn kho được mô tả trong [hướng dẫn inventory](inventory/README.md).
API đọc quyền từ database ở mỗi yêu cầu. Giao diện kiểm tra lại phiên khi chuyển
về trang và mỗi 20 giây. Tắt tài khoản chặn toàn bộ quyền của tài khoản đó.
Quản trị viên có thể đặt lại mật khẩu trong màn hình chỉnh người dùng.

## Phạm vi hiện tại

Đã có tài khoản thật, phiên đăng nhập, lời mời, danh sách kho theo quyền và cập
nhật tên kho. Giao diện cũ, app nhân viên và Warehouse Studio dùng chung cookie
phiên, CSRF token và dữ liệu backend. Mật khẩu dùng cơ chế băm và kiểm tra mật
khẩu của Django.

Warehouse Studio đã lưu sơ đồ theo luồng nháp/công bố, quản lý lịch sử và xung đột phiên bản.
Backend sổ tồn đã có API nhập/chuyển/giữ hàng, kiểm kê, điều chỉnh và đối chiếu.
Backend đơn hàng đã thực thi giữ hàng, giao việc lấy, đóng gói, xuất và ghi nhận
giao hàng. App nhân viên và bản đồ tồn cập nhật theo sự kiện backend. Giao diện
cũ ở cổng 5173 đọc và ghi dữ liệu backend, không dùng localStorage làm nguồn dữ
liệu nghiệp vụ. Các bản demo trình duyệt cũ không được tự nhập vào database.

## API

Các đường dẫn sau dùng tiền tố /api/v1/ và không có dấu / cuối.

| Method | Path | Tác dụng |
| --- | --- | --- |
| GET | auth/session | Trả người dùng hiện tại hoặc null, danh sách kho theo quyền và csrfToken |
| POST | auth/login | email và password |
| POST | auth/logout | Hủy phiên hiện tại |
| POST | auth/accept-invitation | token, email, displayName và password |
| GET | warehouses | Danh sách kho được phép truy cập |
| GET | warehouses/{id} | Thông tin kho theo quyền |
| PATCH | warehouses/{id} | Đổi name, yêu cầu quyền manager hoặc administrator |

Gửi X-CSRFToken cho POST/PATCH, cùng cookie phiên. Phản hồi lỗi có code và message.

## Kiểm tra

Từ thư mục OMS-WMS/backend chạy các lệnh sau.

```powershell
..\..\.venv\Scripts\python.exe manage.py check
..\..\.venv\Scripts\python.exe manage.py test tests
```

Từ OMS-WMS chạy npm test để kiểm tra các luồng demo hiện có.

## Triển khai với PostgreSQL

Đặt OMS_ENV=production, DJANGO_SECRET_KEY và DJANGO_ALLOWED_HOSTS cùng
POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_HOST, POSTGRES_PORT
bằng hệ thống quản lý cấu hình của máy chủ. DJANGO_CSRF_TRUSTED_ORIGINS nhận
danh sách origin HTTPS phân cách bởi dấu phẩy nếu hạ tầng cần cấu hình bổ sung.

Chạy migrate, collectstatic và check --deploy bằng cấu hình triển khai.
Chạy config.wsgi bằng WSGI server dưới HTTPS và phục vụ thư mục staticfiles tại
/static/. Giữ đường dẫn API và cả hai trang trên cùng origin. Nếu reverse proxy
chấm dứt TLS, cấu hình header HTTPS tin cậy ở máy chủ Django phù hợp với proxy.
Launcher local dùng Django runserver cho công việc phát triển.

SQLite đã được kiểm thử trên máy này. PostgreSQL và hạ tầng HTTPS cần kiểm chứng
trong môi trường triển khai. Việc sao lưu, phục hồi, SMTP và vận hành nhiều máy
chủ phải được cấu hình trước khi đưa tài khoản thật của doanh nghiệp lên mạng.


## Giai đoạn 2 — Danh mục và sơ đồ kho

Mở giao diện OMS-WMS tại http://127.0.0.1:5173/ rồi chọn **Warehouse** ở thanh điều hướng. Cổng 8000 dành cho backend và Django admin.

1. Quản trị viên tạo kho tại **Create warehouse**; chọn tổ chức đã được tạo trong trang admin.
2. Trong kho, mở **Units**, tạo đơn vị tính, sau đó mở **SKUs** để tạo mã hàng với đơn vị đó. Danh mục dùng chung trong tổ chức.
3. **Edit draft** mở editor hiện có. Thao tác chỉnh sửa tự lưu lên máy chủ dưới dạng nháp; Ctrl+S cũng lưu nháp. Các công cụ vẽ, floor shape, pan/zoom, undo/redo và import/export JSON vẫn được giữ.
4. **Draft · Review & publish** trở về trang kho. Mở **Review saved draft**, rồi **Publish saved draft** để thay bản công bố. Người xem và nhân viên chỉ nhận sơ đồ đã công bố.
5. **Version history** hiển thị người lưu, thời gian và số phiên bản; tải JSON hoặc **Restore as draft**. Khôi phục tạo phiên bản mới, không tự công bố và không xóa lịch sử.
6. Sau khi công bố kệ, mở **Bins**, chọn kệ theo tên, nhập zone/aisle, tầng và vị trí (vị trí từ 1 đến bays × bins). Mỗi bin có ID cơ sở dữ liệu riêng, mã duy nhất trong kho và một vị trí không trùng nhau.

Nếu gặp xung đột: trong editor, **Export → Layout JSON** để giữ bản đang sửa, rồi **Reload latest** và áp dụng lại thay đổi. Máy chủ yêu cầu expectedRevision; không tự gộp hoặc ghi đè bản mới hơn. Publish và Restore cũng kiểm tra revision. Khi SQLite đang bận ghi, trả lỗi 409 để thử lại, không làm mất phiên bản.

Không thể công bố bản bỏ kệ/giảm sức chứa làm mất bin đang hoạt động. Di chuyển hoặc đổi tên kệ giữ nguyên ID và trạng thái bin. Zone/aisle hiện là nhãn phân loại nhập tay. Backend inventory giai đoạn 3 đã liên kết SKU với số dư theo vị trí và có luồng đưa hàng/chuyển bin. Bin trống có thể archive bằng API inventory; bin còn hàng hoặc tác vụ lấy hàng chờ được bảo vệ. Không tự chuyển dữ liệu demo localStorage vào tài khoản thật; dùng JSON để nhập sơ đồ cần giữ.

API bổ sung (cùng session/CSRF và phân quyền giai đoạn 1):

- GET/POST `/api/v1/warehouse-setup` (admin): tổ chức được phép / tạo kho.
- GET/POST `/api/v1/warehouses/{id}/units`, `/skus`, `/bins`: xem / tạo; chỉ manager được tạo.
- GET `/api/v1/warehouses/{id}/layout`: revision, draft (manager), published.
- PUT cùng URL: `{expectedRevision, project}` lưu nháp; hoặc `{expectedRevision, restoreRevision}` khôi phục nháp.
- POST cùng URL: `{expectedRevision}` công bố nháp hiện có.
- GET `/api/v1/warehouses/{id}/versions`: tối đa 200 phiên bản gần nhất; `?revision=N` tải snapshot cụ thể (manager).

Giới hạn sơ đồ: 20 tầng, 500 phần tử/tầng, JSON khoảng 900 KB. Snapshot lưu đầy đủ hình dạng floor và tọa độ, bin lưu riêng. Máy chủ kiểm tra ID, kích thước, va chạm, biên sàn và hiệu chuẩn ô vuông m/ft; ẩn dimension không đổi diện tích.

Chạy kiểm thử từ thư mục `backend`:

```cmd
"..\..\.venv\Scripts\python.exe" manage.py test tests
```

Từ thư mục OMS-WMS chạy `npm test` cho frontend. Đây vẫn là bản local; cần kiểm thử PostgreSQL, triển khai HTTPS, sao lưu/khôi phục và tải đồng thời trước khi dùng vận hành doanh nghiệp.

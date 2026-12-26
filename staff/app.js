import {createServerAccount} from '/src/server-auth.js';
import {mountServerAccount} from '/src/server-account-ui.js';
import {createOfflineStore} from '/src/offline-store.js';
import {createConfirmationQueue, validateConfirmation} from '/src/offline-queue.js';
import {watchWarehouse} from '/src/live-events.js';
import {createScanAudio} from '/src/scan-audio.js';
import {renderLiveFloor, renderLiveBin} from '/src/server-live-map.js';
import {scanInto} from './scanner.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const account=createServerAccount({retainOnNetworkError:true}), store=createOfflineStore(), scanAudio=createScanAudio();
const main=document.querySelector('#staff-main');
const initialMode=new URLSearchParams(location.search).get('mode');
let warehouse, queue, snapshot, orderSnapshot, putawaySnapshot, floorSnapshot, floorLevel=1, floorColorMode='abc', selectedFloorBinId=null, returnItems=[], cancelledOrders=[], countSkus=[], countUnits=[], countLocations=[], countBalances=[], demoAccounts=[], demoEnabled=false, selected, selectedOrder, selectedPutaway, selectedReturn, mode=['tasks','putaway','floor','count','returns'].includes(initialMode)?initialMode:'tasks', pdaFrame=false, simOffline=false, stopLive, retryTimer, epoch=0, loading=false, syncing=false, page=0, offlineUser=null;
const note=(text,tone='')=>{const node=main.querySelector('[data-note]');if(node){node.textContent=text;node.dataset.tone=tone;}};
const auth=mountServerAccount({host:document.querySelector('#staff-account'),account,onError:error=>note(error.message,'error')});
const user=()=>account.currentUser||offlineUser;
const owner=()=>String(user()?.id||'');
const base=()=>`warehouses/${encodeURIComponent(warehouse.id)}/`;

async function loadDemoAccounts() {
  try {
    const res=await account.request('auth/demo-accounts');
    demoEnabled=Boolean(res.enabled);
    demoAccounts=Array.isArray(res.items)?res.items:[];
  } catch {
    demoEnabled=false;
    demoAccounts=[];
  }
}

function renderStaffLoginCard(headingText, subtitleText) {
  const operators=demoAccounts.filter(a=>a.role==='operator');
  const demoGrid=demoEnabled&&operators.length
    ? `<p style="margin:12px 0 4px;font-weight:700;font-size:13px;color:var(--ink)">Chọn nhanh 1 nhân viên để mô phỏng máy cầm tay PDA:</p>
       <div class="staff-demo-grid">${operators.map(op=>`<button type="button" class="staff-demo-btn" data-switch-staff="${esc(op.email)}"><strong>${esc(op.displayName)}</strong><span>${esc(op.email)}</span><span class="demo-role">Nhân viên kho · Chỉ xem việc của mình</span></button>`).join('')}</div>`
    : '';
  return `<section class="panel welcome staff-login-panel">
    <p class="eyebrow">CHẾ ĐỘ MÁY PDA CÁ NHÂN</p>
    <h2>${esc(headingText)}</h2>
    <p>${esc(subtitleText)}</p>
    ${demoGrid}
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
      <button class="button secondary" type="button" data-login>Đăng nhập bằng Email / Mật khẩu</button>
    </div>
  </section>`;
}

function renderShell() {
  const activeUser=user();
  main.innerHTML=`<div class="staff-heading"><div><p class="eyebrow">VẬN HÀNH KHO · MÁY PDA NHÂN VIÊN</p><h1>Lấy hàng · Đóng gói · In tem · Xuất kho</h1><p>Mỗi nhân viên đăng nhập trên thiết bị riêng và chỉ nhìn thấy, xử lý các đơn hàng hệ thống phân công cho mình.</p></div><span class="connection" data-connection>Connecting…</span></div><p data-note role="status" aria-live="polite"></p>`;
  if(!activeUser){
    main.innerHTML+=renderStaffLoginCard(
      'Đăng nhập tài khoản nhân viên kho',
      'Chọn nhân viên để bắt đầu ca làm việc. Hệ thống chỉ hiển thị đơn hàng được phân công riêng cho nhân viên đang đăng nhập.'
    );
    return;
  }
  if(!account.currentUser)main.querySelector('[data-connection]').textContent='● Offline · saved tasks';
  if(!warehouse){main.innerHTML+='<section class="panel"><h2>Chưa được gán kho</h2><p>Liên hệ quản trị viên để được cấp quyền truy cập kho.</p></section>';return;}
  if(!['manager','operator'].includes(warehouse.role)){main.innerHTML+='<section class="panel"><h2>Chưa có quyền máy quét</h2><p>Ứng dụng PDA chỉ dành cho nhân viên kho.</p></section>';return;}
  // Staff PDA simulates a single-employee handheld: if currently logged in as Manager in demo mode, prompt to pick a staff member.
  if(warehouse.role==='manager'&&demoEnabled&&demoAccounts.some(a=>a.role==='operator')){
    main.querySelector('[data-connection]').textContent='● Chọn nhân viên PDA';
    main.innerHTML+=renderStaffLoginCard(
      'Chọn nhân viên sử dụng máy PDA này',
      `Hiện trình duyệt đang giữ phiên Quản lý (${activeUser.displayName}). Hãy chọn 1 nhân viên bên dưới để mô phỏng giao diện cá nhân — mỗi nhân viên chỉ thấy và xử lý phần việc hệ thống giao cho mình.`
    );
    return;
  }
  const operators=demoAccounts.filter(a=>a.role==='operator');
  const initials=(activeUser.displayName||'NV').trim().slice(0,2).toUpperCase();
  const quickSwitch=demoEnabled&&operators.length
    ? operators.filter(op=>String(op.email||'').toLowerCase()!==String(activeUser.email||'').toLowerCase()).map(op=>`<button type="button" class="button secondary" data-switch-staff="${esc(op.email)}">Đổi → ${esc(op.displayName.split(' ')[0])}</button>`).join('')
    : '';
  main.innerHTML+=`<div class="staff-identity-bar">
    <div class="staff-identity-info">
      <div class="staff-avatar">${esc(initials)}</div>
      <div>
        <strong>${esc(activeUser.displayName)} · Nhân viên kho</strong>
        <small>Đang ở chế độ cá nhân — chỉ hiển thị &amp; thao tác trên các đơn hàng hệ thống phân công riêng cho bạn.</small>
      </div>
    </div>
    <div class="staff-identity-actions">
      ${quickSwitch}
      <button type="button" class="button ghost" data-staff-logout>Đăng xuất</button>
    </div>
  </div>
  <div class="staff-controls">
    <div class="staff-toolbar"><label>Kho làm việc<select data-warehouse>${activeUser.warehouses.filter(w=>['manager','operator'].includes(w.role)).map(w=>`<option value="${esc(w.id)}" ${w.id===warehouse.id?'selected':''}>${esc(w.name)}</option>`).join('')}</select></label><div class="toolbar-actions"><button class="button primary" type="button" data-quick-scan>Quét mã (Camera)</button><button class="button secondary" type="button" data-refresh>Làm mới</button><button class="button ghost" type="button" data-sound-toggle>${scanAudio.muted?'Âm thanh: Tắt':'Âm thanh: Bật'}</button><button class="button ghost" type="button" data-pda-toggle>${pdaFrame?'Khung PDA 410px: Bật':'Khung PDA 410px: Tắt'}</button><button class="button ghost" type="button" data-offline-toggle>${simOffline?'Giả lập Offline: Bật':'Giả lập Offline: Tắt'}</button></div></div>
    <div class="mode-tabs" role="tablist" aria-label="Chế độ máy quét">${[['tasks','Đơn hàng của tôi'],['putaway','Cất hàng lên kệ'],['floor','Sơ đồ kho ABC'],['count','Kiểm kê định kỳ'],['returns','Hoàn / Hủy & QC']].map(([id,lbl])=>`<button type="button" role="tab" aria-selected="${mode===id}" class="mode-tab ${mode===id?'active':''}" data-mode-tab="${id}">${lbl}</button>`).join('')}</div>
  </div><div data-staging-setup></div>
  <section class="stats"><div><strong data-count>—</strong><span>Đơn cần xử lý</span></div><div><strong data-queued>0</strong><span>Chờ đồng bộ</span></div><div><strong data-review>0</strong><span>Cần xem lại</span></div></section>
  <div class="staff-columns"><section class="panel"><div class="panel-heading"><h2>Việc được giao cho tôi</h2><span data-page></span></div><label class="search-label">Tìm đơn, ô kệ hoặc SKU<span class="scan-field"><input type="search" data-search placeholder="Mã đơn, ô kệ hoặc SKU"><button class="button secondary" type="button" data-quick-scan aria-label="Scan barcode with camera">Camera</button></span></label><div data-tasks><p>Đang tải nhiệm vụ…</p></div><div class="paging"><button class="button secondary" data-prev>Trước</button><button class="button secondary" data-next>Tiếp</button></div></section>
  <section class="panel confirm-panel" data-confirm><div class="empty-icon">✓</div><h2>Sẵn sàng thao tác</h2><p>Chọn 1 đơn hàng bên trái để thực hiện lần lượt: Lấy hàng → Đóng gói → In tem vận chuyển → Xuất kho.</p></section></div>
  <section class="panel queue-panel"><div class="panel-heading"><div><h2>Hàng đợi đồng bộ thiết bị</h2><p>Xác nhận được lưu trên máy trước và hoàn tất khi máy chủ chấp nhận.</p></div><button class="button secondary" data-sync>Đồng bộ ngay</button></div><div data-queue></div></section>`;
}

async function queueView() {
  const localQueue=queue, version=epoch;
  if(!localQueue)return;
  const rows=await localQueue.list();
  if(version!==epoch)return;
  main.querySelector('[data-queued]').textContent=rows.filter(r=>r.state==='pending').length;
  main.querySelector('[data-review]').textContent=rows.filter(r=>r.state==='blocked').length;
  main.querySelector('[data-queue]').innerHTML=rows.length?rows.map(row=>`<div class="queue-row"><div><strong>${esc(row.task.orderCode)} · ${esc(row.task.skuCode)}</strong><p>${esc(row.message)}</p></div><span class="badge ${row.state==='blocked'?'warning':''}">${row.state==='blocked'?'Review required':'Waiting to sync'}</span>${row.state==='blocked'?`<button class="button secondary" data-review-task="${row.taskId}">Review task</button>`:''}</div>`).join(''):'<p class="muted">No confirmations waiting on this device.</p>';
  clearTimeout(retryTimer);
  const nextAt=rows.filter(r=>r.state==='pending'&&r.nextRetryAt>0).map(r=>r.nextRetryAt).sort((a,b)=>a-b)[0];
  if(nextAt&&navigator.onLine)retryTimer=setTimeout(()=>sync(),Math.max(250,nextAt-Date.now()));
}

function fmtQty(value) {
  const s=String(value??'0');
  return s.includes('.')?(s.replace(/\.?0+$/,'')||'0'):s;
}

function unitCodeOf(sku) {
  if(!sku)return 'EA';
  if(sku.unitCode)return sku.unitCode;
  if(typeof sku.unit==='string'&&!/^\d+$/.test(sku.unit))return sku.unit;
  const found=countUnits.find(u=>Number(u.id)===Number(sku.unit));
  if(found?.code)return found.code;
  const bal=countBalances.find(b=>b.skuId===sku.id&&b.unit);
  return bal?.unit||'EA';
}

function drawTasks() {
  const cols=main.querySelector('.staff-columns');
  if(cols) cols.classList.toggle('is-floor', mode==='floor');
  if(mode==='putaway')return drawPutaway();
  if(mode==='floor')return drawFloor();
  if(mode==='count')return drawCount();
  if(mode==='returns')return drawReturns();
  const stagingList=orderSnapshot?.staging||snapshot?.staging||[];
  const stagingSetup=main.querySelector('[data-staging-setup]');
  if(stagingSetup&&(orderSnapshot||snapshot))stagingSetup.innerHTML=stagingList.length?'':warehouse.role==='manager'
    ?`<section class="panel staging-setup"><div><h2>Set up a staging location</h2><p>Pick confirmations need a transit location where goods wait for packing or dispatch.</p></div><form data-staging><label>Location code<input name="code" required maxlength="120" placeholder="For example, STAGE-01" autocomplete="off"></label><button class="button primary">Create staging location</button><p data-form-error role="alert"></p></form></section>`
    :'<section class="panel staging-setup"><h2>Staging location not configured</h2><p>Ask a warehouse manager to create a transit location before confirming picks.</p></section>';

  const query=(main.querySelector('[data-search]')?.value||'').toLowerCase();
  const ordersList=(orderSnapshot?.items||[]).filter(o=>{
    const blob=`${o.code} ${o.customerName||''} ${(o.tasks||[]).map(t=>`${t.binCode} ${t.skuCode} ${t.skuName} ${t.assignedTo||''}`).join(' ')}`.toLowerCase();
    return blob.includes(query);
  });

  const activeCount=(orderSnapshot?.items||[]).filter(o=>['allocated','picking','picked','packed'].includes(o.status)).length;
  main.querySelector('[data-count]').textContent=orderSnapshot?activeCount:(snapshot?.total??0);
  main.querySelector('[data-page]').textContent=ordersList.length?`${ordersList.length} đơn hàng`:'Đã xử lý hết';
  main.querySelector('[data-prev]').disabled=page===0;
  main.querySelector('[data-next]').disabled=!snapshot||(page+snapshot.items.length>=snapshot.total);

  const hasLabel=o=>Boolean(o?.shipment?.trackingReference);
  const stageLabel=o=>{
    const s=o.status;
    if(s==='packed')return hasLabel(o)?'Chờ xuất kho (bàn giao ĐVVC)':'Chờ in tem vận chuyển';
    return ({
      allocated:'Cần lấy hàng (Pick)',
      picking:'Đang lấy hàng',
      picked:'Chờ đóng gói (Pack)',
      dispatched:'Đã xuất kho',
      delivered:'Đã giao',
      delivery_failed:'Giao thất bại',
    }[s]||s);
  };
  const stageTone=o=>o.status==='picked'||(o.status==='packed'&&!hasLabel(o))?'warning':(o.status==='packed'||o.status==='dispatched'||o.status==='delivered')?'success':'';

  main.querySelector('[data-tasks]').innerHTML=ordersList.map(order=>{
    const isPickDone=!['allocated','picking'].includes(order.status);
    const isPackDone=['packed','dispatched','delivered','delivery_failed'].includes(order.status);
    const isLabelDone=isPackDone&&hasLabel(order);
    const isShipDone=['dispatched','delivered','delivery_failed'].includes(order.status);
    const step1Cls=isPickDone?'done':'current';
    const step2Cls=isPackDone?'done':(order.status==='picked'?'current':'');
    const step3Cls=isLabelDone?'done':(order.status==='packed'?'current':'');
    const step4Cls=isShipDone?'done':(isLabelDone?'current':'');
    const canReportShortage=['allocated','picking','picked'].includes(order.status);

    const subtasksHtml=(order.tasks||[]).map(task=>{
      const isDone=task.status==='completed';
      const isOpen=selected?.id===task.id;
      const canPick=!isDone&&(task.assignedToId===user()?.id||warehouse.role==='manager');
      return `<div class="order-subtask ${isOpen?'is-active':''} ${isDone?'is-done':''}">
        <div class="order-subtask-info">
          <strong>${esc(task.skuCode)} · ${fmtQty(task.quantity)} ${esc(task.unit)}</strong>
          <small>${esc(task.skuName)}</small>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:3px">
            <span class="pick-bin-badge">📍 Lấy tại ô: ${esc(task.binCode)}</span>
            <span class="assignee-pill">${task.assignedTo?`Hệ thống giao: ${esc(task.assignedTo)}`:'Đang chờ phân công'}</span>
          </div>
        </div>
        ${isDone
          ? ''
          : `<button class="button primary" type="button" data-task="${task.id}" ${canPick?'':'disabled'}>Xem &amp; Xác nhận →</button>`}
      </div>`;
    }).join('');

    const packAction=order.status==='picked'
      ? `<button class="button primary" type="button" data-open-pack="${esc(order.id)}">Đóng gói (Pack) →</button>`
      : order.status==='packed'&&!isLabelDone
        ? `<button class="button primary" type="button" data-open-label="${esc(order.id)}">🖨 In tem vận chuyển →</button>`
        : order.status==='packed'
          ? `<button class="button primary" type="button" data-open-dispatch="${esc(order.id)}">🚚 Xuất kho (bàn giao ĐVVC) →</button><button class="button secondary" type="button" data-reprint-label="${esc(order.id)}">In lại tem</button>`
          : isShipDone
            ? `<small style="color:var(--muted);font-weight:600">${order.shipment.carrier?esc(order.shipment.carrier):'Đã bàn giao ĐVVC'}${order.shipment.trackingReference?` · ${esc(order.shipment.trackingReference)}`:''}</small>`
            : '';

    const shortageBadge=order.shortageCount>0
      ? `<span class="shortage-pill">⚠ Đã báo thiếu (${order.shortageCount})</span>`
      : '';

    return `<article class="task-card ${selectedOrder?.id===order.id?'active':''}">
      <div class="order-card-head">
        <span class="task-order">${esc(order.code)}${order.priority==='express'?' · <strong>EXPRESS</strong>':''}</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">${shortageBadge}<span class="badge ${stageTone(order)}">${stageLabel(order)}</span></div>
      </div>
      <p style="margin:0;color:var(--ink-secondary);font-size:12.5px">Khách: <strong>${esc(order.customerName||'—')}</strong> · Tiến độ: ${order.completedPickCount}/${order.tasks.length} dòng lấy hàng${warehouse.role==='manager'&&order.assignedTo?` · <span class="assignee-pill">Phụ trách: ${esc(order.assignedTo)}</span>`:''}</p>
      <div class="order-stepper" aria-label="Tiến độ đơn hàng">
        <div class="order-step ${step1Cls}">1. Lấy hàng</div>
        <div class="order-step ${step2Cls}">2. Đóng gói</div>
        <div class="order-step ${step3Cls}">3. In tem</div>
        <div class="order-step ${step4Cls}">4. Xuất kho</div>
      </div>
      <div class="order-subtasks">${subtasksHtml}</div>
      <div class="order-actions-row">
        ${packAction}
        ${canReportShortage?`<button class="button danger" type="button" data-open-shortage="${esc(order.id)}">Báo thiếu hàng</button>`:''}
      </div>
    </article>`;
  }).join('')||'<div class="task-empty"><h3>Chưa có đơn hàng cần thao tác</h3><p>Đơn hàng đã cấp phát sẽ tự động hiển thị tại đây theo đúng luồng Lấy hàng → Đóng gói → Xuất kho, đồng thời hệ thống tự chia nhiệm vụ cho từng nhân viên.</p></div>';
}

function drawFloor() {
  const tasksEl=main.querySelector('[data-tasks]');
  const section=main.querySelector('[data-confirm]');
  if(!floorSnapshot||!floorSnapshot.published){
    main.querySelector('[data-count]').textContent='0';
    main.querySelector('[data-page]').textContent='Chưa có sơ đồ kho';
    tasksEl.innerHTML='<div class="task-empty"><h3>Chưa có sơ đồ kho xuất bản</h3><p>Quản lý cần xuất bản sơ đồ mặt bằng kho để nhân viên xem phân khu ABC và vị trí ô kệ.</p></div>';
    section.innerHTML='<div class="empty-icon">🗺</div><h2>Sơ đồ kho ABC</h2><p>Chưa có dữ liệu sơ đồ mặt bằng cho kho này.</p>';
    return;
  }
  const query=(main.querySelector('[data-search]')?.value||'').trim().toLowerCase();
  const allBins=floorSnapshot.bins||[];
  if(query){
    const hit=allBins.find(b=>b.code.toLowerCase().includes(query)||(b.stock||[]).some(s=>`${s.skuCode} ${s.skuName}`.toLowerCase().includes(query)));
    if(hit) selectedFloorBinId=hit.id;
  }
  const slottedCount=allBins.filter(b=>b.slottedAbc).length;
  main.querySelector('[data-count]').textContent=allBins.length;
  main.querySelector('[data-page]').textContent=`${allBins.length} ô kệ đang mở · ${slottedCount} ô đã phân lớp ABC`;
  tasksEl.innerHTML=renderLiveFloor(floorSnapshot.published, allBins, floorLevel, {
    mode: floorColorMode,
    abcSummary: floorSnapshot.abcSummary,
    canOptimize: false,
    selectedBinId: selectedFloorBinId,
  });
  const activeBin=allBins.find(b=>b.id===selectedFloorBinId)||null;
  if(activeBin){
    section.classList.add('has-active');
    section.innerHTML=renderLiveBin(activeBin, {canOptimize: false});
  } else {
    section.classList.remove('has-active');
    section.innerHTML=`<div class="empty-icon">🗺</div><h2>Sơ đồ kho ABC (Chỉ xem)</h2><p>Chạm vào bất kỳ ô kệ nào trên sơ đồ bên trái để xem mặt hàng, số lượng tồn và phân lớp <strong>A / B / C</strong> khi đi xếp hàng hoặc lấy hàng.</p>`;
  }
}

function drawPutaway() {
  if(!putawaySnapshot)return;
  const query=(main.querySelector('[data-search]')?.value||'').toLowerCase();
  const rows=putawaySnapshot.items.filter(item=>`${item.receivingCode} ${item.skuCode} ${item.skuName}`.toLowerCase().includes(query));
  main.querySelector('[data-count]').textContent=rows.length;
  main.querySelector('[data-page]').textContent=`${rows.length} kiện chờ cất kệ`;
  main.querySelector('[data-tasks]').innerHTML=rows.map(item=>`<article class="task-card ${selectedPutaway?.balanceId===item.balanceId?'active':''}"><div class="task-top"><span class="task-order">${esc(item.receivingCode)}</span><span class="badge">Nhóm ${esc(item.abcClass||'C')}${item.suggestedBin?' · Gợi ý: '+esc(item.suggestedBin.binCode):''}</span></div><h3>${esc(item.skuCode)}</h3><p>${esc(item.skuName)}</p><div class="task-bottom"><strong>${fmtQty(item.quantity)} <small>${esc(item.unit)}</small></strong><button class="button primary" data-putaway="${item.balanceId}">Cất lên kệ →</button></div></article>`).join('')||'<div class="task-empty"><h3>Cửa nhập hàng đang trống</h3><p>Chưa có kiện hàng nhập nào đang chờ cất lên kệ.</p></div>';
}

function drawCount() {
  const query=(main.querySelector('[data-search]')?.value||'').toLowerCase();
  const bins=countLocations.filter(l=>l.active&&['bin','receiving'].includes(l.kind));
  const skus=countSkus.filter(s=>`${s.code} ${s.name}`.toLowerCase().includes(query));
  main.querySelector('[data-count]').textContent=skus.length;
  main.querySelector('[data-page]').textContent=`${skus.length} mã SKU kiểm kê`;
  main.querySelector('[data-tasks]').innerHTML=skus.map(s=>{
    const bal=countBalances.filter(b=>b.skuId===s.id).reduce((sum,b)=>sum+Number(b.onHand||0),0);
    const uCode=unitCodeOf(s);
    return `<article class="task-card"><div class="task-top"><span class="task-order">${esc(s.code)}</span><span class="badge">Tồn hệ thống: ${fmtQty(bal)} ${esc(uCode)}</span></div><h3>${esc(s.name)}</h3><div class="task-bottom"><strong>${esc(uCode)}</strong><button class="button primary" type="button" data-count-sku="${s.id}">Kiểm kê định kỳ →</button></div></article>`;
  }).join('')||'<div class="task-empty"><h3>Chưa có SKU nào</h3><p>Tạo danh mục SKU ở trang quản lý trước khi kiểm kê.</p></div>';
  const section=main.querySelector('[data-confirm]');
  if(!section.querySelector('[data-submit-count]')) openCountForm(skus[0], bins);
}

function drawReturns() {
  const query=(main.querySelector('[data-search]')?.value||'').toLowerCase();
  // Lost goods go straight to Manager; Staff PDA handles returns & cancelled orders QC.
  const onlyStaffCases=returnItems.filter(r=>r.kind!=='lost');
  const rows=onlyStaffCases.filter(r=>`${r.code} ${r.orderCode||''} ${r.carrier} ${r.trackingReference} ${r.reason} ${(r.lines||[]).map(l=>`${l.skuCode} ${l.skuName||''}`).join(' ')}`.toLowerCase().includes(query));
  const pendingQc=onlyStaffCases.filter(r=>r.status==='received'||r.status==='rejected').length;
  main.querySelector('[data-count]').textContent=pendingQc;
  main.querySelector('[data-page]').textContent=`${rows.length} phiếu · ${pendingQc} chờ kiểm QC`;
  const intakeBar=`<div class="return-intake-bar"><button class="button primary" type="button" data-open-return-create="return">+ Ghi nhận đơn hoàn</button><button class="button secondary" type="button" data-open-return-create="cancelled">+ Ghi nhận đơn hủy</button></div>`;
  const statusLabel=s=>s==='pending_approval'?'Chờ Quản lý duyệt':s==='inspected'?'Đã duyệt & ghi sổ':s==='rejected'?'Bị từ chối · Kiểm lại QC':'Chờ kiểm QC';
  const statusTone=s=>s==='pending_approval'?'warning':s==='rejected'?'danger':s==='inspected'?'success':'';
  const cards=rows.map(r=>{
    const isCancelled=r.kind==='cancelled';
    const canQc=r.status==='received'||r.status==='rejected';
    const linesSummary=(r.lines||[]).map(l=>`${esc(l.skuCode)} ×${fmtQty(l.receivedQty)}`).join(', ');
    const reasonHtml=r.reason?`<p class="return-reason"><strong>Lý do:</strong> ${esc(r.reason)}</p>`:'';
    const rejectHtml=r.status==='rejected'&&r.reviewNote?`<p class="return-reject-note">Ghi chú Quản lý: ${esc(r.reviewNote)}</p>`:'';
    const foot=canQc
      ? `<button class="button primary" type="button" data-open-return-qc="${esc(r.id)}">${r.status==='rejected'?'Kiểm lại QC →':'Kiểm tra QC →'}</button>`
      : (r.status==='pending_approval'
        ? `<span class="muted">Đang chờ Quản lý duyệt</span>`
        : `<span class="muted">${r.restockTransactionId?`Sổ cái TX-${esc(r.restockTransactionId.slice(0,8).toUpperCase())}`:'Đã ghi sổ cái'}</span>`);
    return `<article class="task-card ${selectedReturn?.id===r.id?'active':''}">
      <div class="task-top"><span class="task-order">${esc(r.code)} · ${isCancelled?'Đơn hủy':'Đơn hoàn'}${r.orderCode?` (${esc(r.orderCode)})`:''}</span><span class="badge ${statusTone(r.status)}">${statusLabel(r.status)}</span></div>
      <h3>${linesSummary || '—'}</h3>
      <p>${esc(r.carrier||'—')}${r.trackingReference?` · ${esc(r.trackingReference)}`:''}</p>
      ${reasonHtml}${rejectHtml}
      <div class="task-bottom"><small class="muted">${new Date(r.createdAt).toLocaleString()}</small>${foot}</div>
    </article>`;
  }).join('');
  main.querySelector('[data-tasks]').innerHTML=`${intakeBar}${cards||'<div class="task-empty"><h3>Chưa có phiếu hoàn hoặc hủy</h3><p>Bấm nút trên để ghi nhận đơn hoàn hoặc đơn hủy và kiểm tra QC gửi Quản lý duyệt. (Hàng thất lạc sẽ chuyển thẳng cho Quản lý xử lý.)</p></div>'}`;
  const section=main.querySelector('[data-confirm]');
  if(!section.querySelector('[data-staff-create-return],[data-staff-submit-qc]')){
    const nextQc=rows.find(r=>r.status==='received'||r.status==='rejected');
    if(nextQc) openReturnQcFormStaff(nextQc);
    else openReturnCreateForm('return');
  }
}

function openReturnCreateForm(kind='return') {
  selectedReturn=null;
  const isCancelled=kind==='cancelled';
  const section=main.querySelector('[data-confirm]');
  if(!countSkus.length){
    section.innerHTML='<div class="empty-icon">✓</div><h2>Hoàn / Hủy &amp; QC</h2><p>Chưa có mã SKU nào trong kho.</p>';
    return;
  }
  const stamp=new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14);
  const cancelledPicker=isCancelled
    ? `<label>Liên kết đơn đã hủy (tùy chọn)<select name="orderId" data-cancelled-order-pick><option value="">-- Nhập thủ công / Không chọn đơn --</option>${cancelledOrders.map(o=>{
        const firstLine=o.lines?.[0];
        return `<option value="${esc(o.id)}" data-sku-id="${firstLine?firstLine.skuId:''}" data-qty="${firstLine?fmtQty(firstLine.quantity):'1'}">${esc(o.code)} · ${esc(o.customerName||'—')}${firstLine?` (${esc(firstLine.skuCode)} ×${fmtQty(firstLine.quantity)})`:''}</option>`;
      }).join('')}</select></label>`
    : '';
  section.innerHTML=`<p class="eyebrow">${isCancelled?'TIẾP NHẬN ĐƠN HỦY · CANCELLED ORDER':'TIẾP NHẬN ĐƠN HOÀN · RETURN'}</p>
    <h2>${isCancelled?'Ghi nhận đơn hủy':'Ghi nhận đơn hoàn'}</h2>
    <p>${isCancelled?'Nhân viên ghi nhận hàng từ đơn bị hủy (hủy sau lấy hàng / hủy hoàn về kho), sau đó kiểm QC để nhập lại kệ hoặc loại hủy.':'Nhân viên tiếp nhận hàng khách hoàn về kho, sau đó kiểm tra QC và gửi Quản lý phê duyệt.'}</p>
    <form data-staff-create-return>
      <input type="hidden" name="kind" value="${isCancelled?'cancelled':'return'}">
      ${cancelledPicker}
      <label>${isCancelled?'Mã phiếu đơn hủy':'Mã phiếu hoàn'}<input name="code" required maxlength="80" value="${isCancelled?'CXL':'RMA'}-${stamp}"></label>
      <label>Đơn vị vận chuyển / Nguồn<input name="carrier" maxlength="150" placeholder="${isCancelled?'Nội bộ kho, Shopee, Lazada, TikTok…':'GHN, GHTK, SPX…'}"></label>
      <label>Mã vận đơn / Tham chiếu<span class="scan-field"><input name="trackingReference" maxlength="200" placeholder="Nhập hoặc quét mã vận đơn / mã đơn"><button class="button secondary" type="button" data-camera="trackingReference">Camera</button></span></label>
      <label>${isCancelled?'Lý do hủy đơn':'Lý do hoàn hàng'}<input name="reason" required maxlength="500" placeholder="${isCancelled?'Khách hủy đơn trước khi giao, hủy sau khi đã lấy hàng…':'Khách đổi size, sai mẫu, từ chối nhận…'}"></label>
      <label>Mã sản phẩm (SKU)<select name="skuId" required>${countSkus.map(s=>`<option value="${s.id}">${esc(s.code)} · ${esc(s.name)}</option>`).join('')}</select></label>
      <label>${isCancelled?'Số lượng hàng hủy cần kiểm':'Số lượng hoàn về'}<input name="quantity" type="number" min="0.000001" step="any" value="1" required></label>
      <p data-form-error role="alert"></p>
      <button class="button primary confirm-button" type="submit">${isCancelled?'Ghi nhận đơn hủy & mở kiểm QC':'Ghi nhận đơn hoàn & mở kiểm QC'}</button>
    </form>`;
}

async function openReturnQcFormStaff(ret) {
  selectedReturn=ret;
  const isCancelled=ret.kind==='cancelled';
  const section=main.querySelector('[data-confirm]');
  const activeLocs=countLocations.filter(l=>l.active&&['bin','receiving'].includes(l.kind));
  const suggestedBySku=new Map();
  await Promise.all((ret.lines||[]).map(async l=>{
    try{
      const res=await account.request(base()+`inventory/putaway-suggestions?skuId=${l.skuId}&limit=1`);
      if(res.items?.[0]) suggestedBySku.set(l.skuId, res.items[0]);
    }catch{}
  }));
  const rejectBanner=ret.status==='rejected'&&ret.reviewNote
    ? `<p class="return-reject-note"><strong>Quản lý từ chối QC trước đó:</strong> ${esc(ret.reviewNote)}</p>`:'';
  const linesHtml=(ret.lines||[]).map(l=>{
    const totalVal=fmtQty(l.receivedQty);
    const hasPrev=ret.status==='rejected';
    const defRestock=hasPrev?fmtQty(l.restockQty):totalVal;
    const defDamaged=hasPrev?fmtQty(l.damagedQty):'0';
    const sug=suggestedBySku.get(l.skuId);
    const preferredLocId=l.destinationLocationId||sug?.locationId||activeLocs[0]?.id||'';
    const locOptions=activeLocs.map(loc=>`<option value="${loc.id}" ${Number(preferredLocId)===loc.id?'selected':''}>${esc(loc.code)} · ${loc.kind==='receiving'?'Cửa nhập':'Ô kệ'}${sug?.locationId===loc.id?' (Gợi ý)':''}</option>`).join('');
    return `<div class="qc-line-box" data-staff-qc-line="${l.skuId}">
      <h4>${esc(l.skuCode)} · ${esc(l.skuName||'')} (${totalVal} ${esc(l.unit)})</h4>
      <div class="qc-qty-grid">
        <label>Tái nhập kho (ATP)<input type="number" name="restockQty" min="0" step="any" value="${esc(defRestock)}" required></label>
        <label>Hư hỏng / lỗi<input type="number" name="damagedQty" min="0" step="any" value="${esc(defDamaged)}" required></label>
        <input type="hidden" name="lostQty" value="0">
      </div>
      <label>Vị trí tái nhập lên kệ<select name="destinationLocationId">${locOptions||'<option value="">Chưa có ô kệ</option>'}</select></label>
      <label>Ghi chú kiểm QC<input name="qcNote" maxlength="500" value="${esc(l.qcNote||'')}" placeholder="Nguyên tem mác, rách chỉ, bẩn vải…"></label>
    </div>`;
  }).join('');
  section.innerHTML=`<p class="eyebrow">${isCancelled?'KIỂM TRA QC ĐƠN HỦY':'KIỂM TRA QC ĐƠN HOÀN'} · ${esc(ret.code)}</p>
    <h2>${isCancelled?'Phân loại QC đơn hủy':'Phân loại QC đơn hoàn'}</h2>
    <p>${esc(ret.carrier||'—')}${ret.trackingReference?` · ${esc(ret.trackingReference)}`:''} · Kết quả QC sẽ chuyển Quản lý duyệt trước khi cộng tồn &amp; ghi sổ cái.</p>
    ${rejectBanner}
    <form data-staff-submit-qc="${esc(ret.id)}">
      <label>${isCancelled?'Lý do hủy đơn':'Lý do hoàn hàng'}<input name="reason" required maxlength="500" value="${esc(ret.reason||'')}" placeholder="${isCancelled?'Ghi rõ lý do hủy đơn':'Ghi rõ lý do khách hoàn hàng'}"></label>
      ${linesHtml}
      <p data-form-error role="alert"></p>
      <button class="button primary confirm-button" type="submit">Gửi kết quả QC cho Quản lý duyệt</button>
    </form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function openCountForm(sku, bins) {
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const activeBins=bins||countLocations.filter(l=>l.active&&['bin','receiving'].includes(l.kind));
  if(!sku||!activeBins.length){
    section.innerHTML='<div class="empty-icon">✓</div><h2>Kiểm kê định kỳ</h2><p>Cần có ít nhất 1 mã SKU và 1 ô kệ đang hoạt động trong kho.</p>';
    return;
  }
  const balFor=(locId)=>{
    const row=countBalances.find(b=>b.skuId===sku.id&&b.location.id===locId);
    return row?Number(row.onHand||0):0;
  };
  // Prefer a bin that currently holds stock for this SKU so staff can inspect it immediately.
  const defaultLoc=activeBins.find(l=>balFor(l.id)>0)||activeBins[0];
  const uCode=unitCodeOf(sku);
  section.innerHTML=`<p class="eyebrow">KIỂM KÊ ĐỊNH KỲ · ĐỐI SOÁT TỒN KHO</p><h2>${esc(sku.code)}</h2><p>${esc(sku.name)} · Đối chiếu tồn hệ thống với số đếm thực tế theo kỳ. Nếu có chênh lệch, phiếu sẽ chuyển Quản lý duyệt trước khi điều chỉnh sổ cái.</p>
    <form data-submit-count>
      <input type="hidden" name="skuId" value="${sku.id}">
      <label>Kỳ kiểm kê<select name="period" required>
        <option value="Kiểm kê tuần">Kiểm kê định kỳ tuần</option>
        <option value="Kiểm kê tháng">Kiểm kê định kỳ tháng</option>
        <option value="Kiểm kê quý">Kiểm kê định kỳ quý</option>
        <option value="Kiểm kê đột xuất">Kiểm kê đột xuất</option>
      </select></label>
      <label>Vị trí / Ô kệ kiểm kê<select name="locationId" required>${activeBins.map(l=>`<option value="${l.id}" ${l.id===defaultLoc.id?'selected':''}>${esc(l.code)} · ${l.kind==='receiving'?'Cửa nhập':'Ô kệ'} (Tồn hệ thống: ${fmtQty(balFor(l.id))} ${esc(uCode)})</option>`).join('')}</select></label>
      <label>Số lượng kiểm đếm thực tế (${esc(uCode)})<input name="countedQuantity" type="number" min="0" step="any" required placeholder="Nhập số đếm thực tế trên kệ"></label>
      <label>Ghi chú kiểm kê<input name="reason" maxlength="400" placeholder="Ví dụ: Khớp sổ, lệch do hàng lỗi đường may, kiểm kê cuối tuần…"></label>
      <p data-form-error role="alert"></p>
      <button class="button primary confirm-button" type="submit">Gửi phiếu kiểm kê định kỳ</button>
    </form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function openPutaway(item) {
  selectedPutaway=item;drawPutaway();
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const bins=putawaySnapshot?.bins||[];
  const suggestedCode=item.suggestedBin?.binCode||'';
  const cleanQty=fmtQty(item.quantity);
  const hint=item.suggestedBin?`<div class="pick-guide-card"><div class="pick-guide-cell highlight"><span>📍 Ô kệ gợi ý tối ưu (Nhóm ${esc(item.abcClass||'C')})</span><strong>${esc(suggestedCode)}</strong><div style="margin-top:8px"><button class="button secondary" type="button" data-locate-bin="${esc(suggestedCode)}" style="min-height:34px;padding:6px 10px;font-size:12px">🗺 Xem vị trí ô trên Sơ đồ kho ABC →</button></div></div><div class="pick-guide-cell"><span>Mặt hàng (SKU)</span><strong>${esc(item.skuCode)}</strong><small style="color:var(--muted)">${esc(item.skuName)}</small></div><div class="pick-guide-cell"><span>Số lượng chờ cất</span><strong>${esc(cleanQty)} ${esc(item.unit)}</strong></div></div>`:'';
  section.innerHTML=`<p class="eyebrow">CẤT HÀNG LÊN KỆ · ${esc(item.receivingCode)} · NHÓM ${esc(item.abcClass||'C')}</p><h2>${esc(item.skuCode)}</h2><p>${esc(item.skuName)} · Đang chờ tại cửa nhập <strong>${esc(item.receivingCode)}</strong>.</p>${hint}<form data-complete-putaway>
    <input type="hidden" name="receivingCode" value="${esc(item.receivingCode)}">
    <label>1. Mã SKU<span class="scan-field"><input name="skuCode" value="${esc(item.skuCode)}" autocomplete="off" autocapitalize="characters" required placeholder="Quét hoặc nhập mã SKU"><button class="button secondary" type="button" data-camera="skuCode">Camera</button></span></label>
    <label>2. Ô kệ đích<span class="scan-field"><input name="binCode" list="putaway-bins" value="${esc(suggestedCode)}" autocomplete="off" autocapitalize="characters" required placeholder="${esc(suggestedCode||'Chọn hoặc quét mã ô kệ')}"><button class="button secondary" type="button" data-camera="binCode">Camera</button></span><datalist id="putaway-bins">${bins.map(b=>`<option value="${esc(b.binCode)}">`).join('')}</datalist></label>
    <label>3. Số lượng cất lên kệ (${esc(item.unit)})<input name="quantity" inputmode="decimal" autocomplete="off" required value="${esc(cleanQty)}"></label>
    <p data-form-error role="alert"></p><button class="button primary confirm-button" type="submit">✓ Xác nhận cất lên kệ</button></form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function openTask(task) {
  selected=task;
  selectedOrder=(orderSnapshot?.items||[]).find(o=>o.id===task.orderId)||null;
  drawTasks();
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const cleanQty=esc(fmtQty(task.quantity));
  const staging=orderSnapshot?.staging||snapshot?.staging||[];
  const defaultStaging=staging[0]?.code||'';
  section.innerHTML=`<p class="eyebrow">CHỈ DẪN LẤY HÀNG · ĐƠN ${esc(task.orderCode)}</p>
    <h2>Đến đúng ô kệ bên dưới để lấy hàng</h2>
    <p><span class="assignee-pill">Hệ thống giao: ${esc(task.assignedTo||'—')}</span></p>
    <div class="pick-guide-card">
      <div class="pick-guide-cell highlight">
        <span>📍 Ô kệ chỉ định (lấy tại đây để đúng tồn kho)</span>
        <strong>${esc(task.binCode)}</strong>
      </div>
      <div class="pick-guide-cell">
        <span>Mặt hàng (SKU)</span>
        <strong>${esc(task.skuCode)}</strong>
        <small style="color:var(--muted)">${esc(task.skuName)}</small>
      </div>
      <div class="pick-guide-cell">
        <span>Số lượng cần lấy</span>
        <strong>${cleanQty} ${esc(task.unit)}</strong>
      </div>
    </div>
    <form data-complete>
      <label>Đưa hàng ra khu tập kết (Staging)<select name="stagingCode" required>${staging.map((s,idx)=>`<option value="${esc(s.code)}" ${idx===0?'selected':''}>${esc(s.code)}</option>`).join('')||'<option value="">Chưa có khu tập kết</option>'}</select></label>
      <details class="pick-optional-scan">
        <summary>▸ Quét mã kiểm chứng bằng Camera (tùy chọn)</summary>
        <label>Ô kệ<span class="scan-field"><input name="binCode" value="${esc(task.binCode)}" autocomplete="off" autocapitalize="characters" maxlength="120" required><button class="button secondary" type="button" data-camera="binCode" aria-label="Scan bin with camera">Camera</button></span></label>
        <label>Mã SKU<span class="scan-field"><input name="skuCode" value="${esc(task.skuCode)}" autocomplete="off" autocapitalize="characters" maxlength="60" required><button class="button secondary" type="button" data-camera="skuCode" aria-label="Scan SKU with camera">Camera</button></span></label>
        <label>Số lượng (${esc(task.unit)})<input name="quantity" inputmode="decimal" autocomplete="off" required value="${cleanQty}"></label>
      </details>
      <p class="form-help">Đến đúng ô <strong>${esc(task.binCode)}</strong>, lấy đủ <strong>${cleanQty} ${esc(task.unit)}</strong> ${esc(task.skuCode)} đưa ra <strong>${esc(defaultStaging||'khu tập kết')}</strong> rồi bấm xác nhận. Nếu trên kệ thiếu hàng, bấm <strong>Báo thiếu hàng</strong>.</p>
      <p data-form-error role="alert"></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="button primary confirm-button" type="submit">✓ Xác nhận đã lấy xong</button>
        <button class="button danger" type="button" data-open-shortage="${esc(task.orderId)}" data-shortage-task="${task.id}">Báo thiếu hàng</button>
      </div>
    </form>`;
  queueView().catch(error=>note(error.message,'error'));
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function openPack(order) {
  selected=null;
  selectedOrder=order;
  drawTasks();
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const linesHtml=(order.lines||[]).map(l=>`<li><span><strong>${esc(l.skuCode)}</strong> · ${esc(l.skuName)}</span><strong>${fmtQty(l.quantity)} ${esc(l.unit)}</strong></li>`).join('');
  section.innerHTML=`<p class="eyebrow">BƯỚC 2 · ĐÓNG GÓI (PACK) · ${esc(order.code)}</p>
    <h2>Xác nhận đóng gói đơn hàng</h2>
    <p>Tất cả dòng hàng đã được lấy ra khu tập kết. Kiểm tra lại số lượng trước khi niêm phong kiện hàng.</p>
    <ul class="pack-lines">${linesHtml}</ul>
    <form data-complete-pack="${esc(order.id)}">
      <label>Số kiện hàng đóng gói (packageCount)<input name="packageCount" type="number" min="1" max="1000" step="1" value="1" required></label>
      <p class="form-help">Sau khi xác nhận đóng gói, hệ thống chuyển ngay sang <strong>Bước 3: In tem vận chuyển</strong>.</p>
      <p data-form-error role="alert"></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="button primary confirm-button" type="submit">✓ Xác nhận đã đóng gói</button>
        <button class="button danger" type="button" data-open-shortage="${esc(order.id)}">Báo thiếu hàng</button>
      </div>
    </form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function renderQrSvg(text) {
  try {
    if(window.ZXing?.BrowserQRCodeSvgWriter){
      const writer=new window.ZXing.BrowserQRCodeSvgWriter();
      const svg=writer.write(String(text||''),82,82);
      return svg.outerHTML;
    }
  } catch {}
  return `<div style="font:700 10px monospace;text-align:center;line-height:1.2">QR<br>${esc(String(text||'').slice(-6))}</div>`;
}

async function openLabel(order, {reprint=false}={}) {
  selected=null;
  selectedOrder=order;
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  section.innerHTML='<p class="eyebrow">BƯỚC 3 · IN TEM VẬN CHUYỂN</p><h2>Đang tạo tem vận chuyển…</h2>';
  try {
    const lbl=await account.request(base()+`staff/orders/${order.id}/label`,{method:'POST',data:{}});
    await load({cached:false});
    const updated=(orderSnapshot?.items||[]).find(o=>o.id===order.id)||order;
    selectedOrder=updated;
    drawTasks();
    const platformName=({shopee:'Shopee',lazada:'Lazada',tiktok:'TikTok Shop'}[lbl.platform]||'Đơn kho');
    const itemsRows=(lbl.lines||[]).map(l=>`<tr><td><strong>${esc(l.skuCode)}</strong> · ${esc(l.skuName)}</td><td>${fmtQty(l.quantity)} ${esc(l.unit)}</td></tr>`).join('');
    const qrHtml=renderQrSvg(lbl.trackingReference||lbl.orderCode);
    section.innerHTML=`<p class="eyebrow">BƯỚC 3 · IN TEM VẬN CHUYỂN · ${esc(lbl.orderCode)}</p>
      <h2>${reprint||lbl.reprint?'Tem vận chuyển (In lại)':'Đã tạo tem vận chuyển'}</h2>
      <p>Dán tem lên kiện hàng trước khi chuyển sang <strong>Bước 4: Xuất kho (bàn giao ĐVVC)</strong>.</p>
      <div class="shipping-label" id="printable-shipping-label">
        <div class="shipping-label-head">
          <div>
            <div class="shipping-label-carrier">${esc(lbl.carrier||'Đơn vị vận chuyển')}</div>
            <div style="font-size:12px;color:#475569">Kho xuất: ${esc(lbl.warehouseName||'')}</div>
          </div>
          <span class="shipping-label-platform">${esc(platformName)}${lbl.priority==='express'?' · HỎA TỐC':''}</span>
        </div>
        <div class="shipping-label-track">
          <div>
            <div style="font-size:11px;font-weight:700;color:#475569;text-transform:uppercase">Mã vận đơn (Tracking)</div>
            <div class="shipping-label-code">${esc(lbl.trackingReference)}</div>
            <div style="font-size:12px;color:#334155;margin-top:2px">Mã đơn: <strong>${esc(lbl.orderCode)}</strong> · Số kiện: <strong>${lbl.packageCount||1}</strong></div>
          </div>
          <div class="shipping-label-qr" aria-label="QR mã vận đơn">${qrHtml}</div>
        </div>
        <div class="shipping-label-grid">
          <div><strong>Người nhận</strong>${esc(lbl.customerName||'—')}</div>
          <div><strong>Địa chỉ giao hàng</strong>${esc(lbl.shipTo||'—')}</div>
        </div>
        <table class="shipping-label-items">
          <thead><tr><th>Sản phẩm thời trang</th><th>SL</th></tr></thead>
          <tbody>${itemsRows}</tbody>
        </table>
        <div class="shipping-label-foot"><span>${esc(lbl.shopName||'OMS-WMS Fashion')}</span><span>Đã kiểm đủ &amp; đóng gói</span></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
        <button class="button secondary" type="button" data-print-label>🖨 In tem (Print)</button>
        ${updated.status==='packed'?`<button class="button primary confirm-button" type="button" data-open-dispatch="${esc(updated.id)}">Tiếp tục: Xuất kho (Bước 4) →</button>`:''}
      </div>`;
    scanAudio.play('success');
    note(`Đã xuất tem vận chuyển ${lbl.trackingReference} (${lbl.carrier}) cho đơn ${lbl.orderCode}.`);
  } catch(error) {
    scanAudio.play('error');
    section.innerHTML=`<p class="eyebrow">BƯỚC 3 · IN TEM VẬN CHUYỂN</p><h2>Không thể tạo tem</h2><p role="alert" style="color:var(--danger)">${esc(error.message)}</p>`;
    note(error.message,'error');
  }
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

function openDispatch(order) {
  selected=null;
  selectedOrder=order;
  drawTasks();
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const ship=order.shipment||{};
  const linesHtml=(order.lines||[]).map(l=>`<li><span><strong>${esc(l.skuCode)}</strong> · ${esc(l.skuName)}</span><strong>${fmtQty(l.quantity)} ${esc(l.unit)}</strong></li>`).join('');
  section.innerHTML=`<p class="eyebrow">BƯỚC 4 · XUẤT KHO (BÀN GIAO ĐVVC) · ${esc(order.code)}</p>
    <h2>Xác nhận bàn giao xuất kho</h2>
    <p>Kiểm tra tem đã dán trên kiện hàng rồi bấm xác nhận để xuất kho, trừ tồn thực tế và lập phiếu xuất kho (Dispatch Document).</p>
    <div class="pick-guide-card">
      <div class="pick-guide-cell highlight">
        <span>🚚 Mã vận đơn trên tem</span>
        <strong>${esc(ship.trackingReference||'Chưa có tem')}</strong>
      </div>
      <div class="pick-guide-cell">
        <span>Đơn vị vận chuyển</span>
        <strong>${esc(ship.carrier||'—')}</strong>
      </div>
      <div class="pick-guide-cell">
        <span>Số kiện đóng gói</span>
        <strong>${ship.packageCount||1} kiện</strong>
      </div>
    </div>
    <ul class="pack-lines">${linesHtml}</ul>
    <form data-complete-dispatch="${esc(order.id)}">
      <details class="pick-optional-scan">
        <summary>▸ Quét mã vận đơn kiểm chứng bằng Camera (tùy chọn)</summary>
        <label>Mã vận đơn<span class="scan-field"><input name="scannedTracking" autocomplete="off" autocapitalize="characters" placeholder="${esc(ship.trackingReference||'Quét mã vận đơn trên tem')}"><button class="button secondary" type="button" data-camera="scannedTracking">Camera</button></span></label>
      </details>
      <p data-form-error role="alert"></p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="button primary confirm-button" type="submit">🚚 Xác nhận đã xuất kho</button>
        <button class="button secondary" type="button" data-reprint-label="${esc(order.id)}">🖨 Xem / In lại tem</button>
      </div>
    </form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

async function openShortage(order, taskId=null) {
  selectedOrder=order;
  const targetTask=(order.tasks||[]).find(t=>t.id===Number(taskId))||(order.tasks||[]).find(t=>t.status==='pending')||order.tasks[0];
  const section=main.querySelector('[data-confirm]');
  section.classList.add('has-active');
  const taskOptions=(order.tasks||[]).map(t=>`<option value="${t.id}" ${targetTask&&t.id===targetTask.id?'selected':''}>${esc(t.skuCode)} · ${esc(t.binCode)} (Cần ${fmtQty(t.quantity)} ${esc(t.unit)})</option>`).join('');
  section.innerHTML=`<p class="eyebrow">BÁO THIẾU HÀNG · ${esc(order.code)}</p>
    <h2>Ghi nhận thiếu hàng thực tế</h2>
    <p>Chọn dòng hàng bị thiếu và nhập số lượng thực tế kiểm đếm trên kệ. Phiếu sẽ gửi thẳng đến mục <strong>Cần xử lý</strong> của Quản lý để duyệt đối soát.</p>
    <form data-submit-shortage="${esc(order.id)}">
      <label>Dòng hàng / Ô kệ bị thiếu<select name="taskId" required>${taskOptions}</select></label>
      <label>Số lượng thực tế trên kệ (nhỏ hơn tồn hệ thống)<input name="countedQuantity" type="number" min="0" step="any" required placeholder="Ví dụ: 0"></label>
      <label>Ghi chú nguyên nhân thiếu hàng<input name="reason" maxlength="400" placeholder="Ví dụ: Hết hàng thực tế trên kệ, sai lệch kiểm kê, hàng rách không xuất được…"></label>
      <p data-form-error role="alert"></p>
      <button class="button danger confirm-button" type="submit">Gửi báo thiếu hàng cho Quản lý</button>
    </form>`;
  if(matchMedia('(max-width:760px)').matches||pdaFrame)section.scrollIntoView({behavior:'smooth',block:'start'});
}

async function load({cached=true}={}) {
  if(loading||!warehouse||!user())return;
  loading=true;
  const version=epoch, userId=owner(), id=warehouse.id;
  try {
    const [next, ordersRes]=await Promise.all([
      account.request(base()+`staff/tasks?offset=${page}`),
      account.request(base()+'staff/orders').catch(()=>orderSnapshot),
    ]);
    if(version!==epoch)return;
    snapshot=next;
    if(ordersRes) orderSnapshot=ordersRes;
    await store.saveCache(userId,id,next);
    if(mode==='putaway')putawaySnapshot=await account.request(base()+'staff/putaway').catch(()=>putawaySnapshot);
    if(mode==='floor')floorSnapshot=await account.request(base()+'live-floor').catch(()=>floorSnapshot);
    if(mode==='count'){
      const [sRes,uRes,lRes,bRes]=await Promise.all([
        account.request(base()+'skus').catch(()=>({items:[]})),
        account.request(base()+'units').catch(()=>({items:[]})),
        account.request(base()+'inventory/locations').catch(()=>({items:[]})),
        account.request(base()+'inventory/balances?limit=200&offset=0').catch(()=>({items:[]})),
      ]);
      countSkus=sRes.items||[];countUnits=uRes.items||[];countLocations=lRes.items||[];countBalances=bRes.items||[];
    }
    if(mode==='returns'){
      const [rRes,sRes,lRes,oRes]=await Promise.all([
        account.request(base()+'returns').catch(()=>({items:[]})),
        account.request(base()+'skus').catch(()=>({items:[]})),
        account.request(base()+'inventory/locations').catch(()=>({items:[]})),
        account.request(base()+'orders?limit=50').catch(()=>({items:[]})),
      ]);
      returnItems=rRes.items||[];countSkus=sRes.items||[];countLocations=lRes.items||[];
      cancelledOrders=(oRes.items||[]).filter(o=>o.status==='cancelled'||o.status==='partially_cancelled');
    }
    if(version!==epoch)return;
    drawTasks();note('Đã đồng bộ nhiệm vụ đơn hàng với máy chủ.');
    if(selected&&!snapshot.items.some(t=>t.id===selected.id)){
      const parentOrder=(orderSnapshot?.items||[]).find(o=>o.id===selected.orderId);
      selected=null;
      if(parentOrder&&parentOrder.status==='picked') openPack(parentOrder);
      else main.querySelector('[data-confirm]').innerHTML='<div class="empty-icon">✓</div><h2>Đã hoàn tất bước lấy hàng</h2><p>Tiến độ đơn hàng đã được đồng bộ với máy chủ.</p>';
    }
    if(!stopLive) stopLive=watchWarehouse({warehouseId:id,userId,after:next.cursor,
      onChange:()=>load({cached:false}),onStatus:status=>{
        if(version===epoch)main.querySelector('[data-connection]').textContent=status==='connected'?'● Connected':'Reconnecting…';
      },onAccessLost:()=>{stopLive?.();stopLive=null;account.refresh().catch(error=>note(error.message,'error'));}});
  } catch(error) {
    if(version!==epoch)return;
    if(error.code==='NETWORK'){
      if(cached&&!snapshot){const saved=await store.loadCache(userId,id);if(version!==epoch)return;snapshot=saved?.data;}
      drawTasks();note('Offline · previously loaded tasks remain available. Confirmations wait on this device until the server accepts them.','warning');
      main.querySelector('[data-connection]').textContent='● Offline';
    } else {
      snapshot=null;selected=null;main.querySelector('[data-tasks]').textContent='Tasks are unavailable.';
      main.querySelector('[data-confirm]').textContent='Refresh your access before confirming work.';note(error.message,'error');
      await account.refresh().catch(()=>{});
    }
  } finally {if(version===epoch)loading=false;}
}

async function sync({manual=false}={}) {
  if(syncing||!queue)return;
  if(simOffline){note('Simulated Offline mode · confirmations stay queued locally until Wi-Fi is restored.','warning');return;}
  syncing=true;const current=queue,version=epoch;
  try {
    await account.refresh();
    if(version!==epoch)return;
    if(String(account.currentUser?.id??'')!==owner())return;
    await current.flush({manual});
    if(version!==epoch)return;
    await queueView();await load({cached:false});
  } catch(error){note(error.code==='NETWORK'?'Offline · your confirmations are saved on this device.':error.message,'warning');}
  finally {syncing=false;}
}

async function openWarehouse() {
  epoch++;stopLive?.();stopLive=null;loading=false;snapshot=null;orderSnapshot=null;floorSnapshot=null;selected=null;selectedOrder=null;selectedFloorBinId=null;queue=null;page=0;
  await loadDemoAccounts();
  renderShell();
  if(!warehouse||!user())return;
  if(warehouse.role==='manager'&&demoEnabled&&demoAccounts.some(a=>a.role==='operator'))return;
  const version=epoch,userId=owner(),id=warehouse.id;
  queue=createConfirmationQueue({store,userId,warehouseId:id,isOwner:()=>owner()===userId&&warehouse?.id===id&&version===epoch,
    send:row=>account.request(`warehouses/${encodeURIComponent(id)}/staff/tasks/${row.taskId}/complete`,{method:'POST',data:row.payload}),
    lock:fn=>navigator.locks?navigator.locks.request(`oms-staff-sync:${userId}:${id}`,fn):fn(),
    onChange:()=>{if(version===epoch)queueView().catch(e=>note(e.message,'error'));}});
  if(version!==epoch)return;
  await queueView();await load();await sync();
}

account.subscribe(activeUser=>{
  // A successful session check with no user means the cached offline identity
  // must no longer keep the previous user's workspace visible.
  offlineUser=null;
  if(activeUser)store.saveProfile(activeUser).catch(()=>{});
  const wanted=new URLSearchParams(location.search).get('warehouse');
  warehouse=user()?.warehouses.find(w=>w.id===wanted)||user()?.warehouses.find(w=>w.id==='hcm')||user()?.warehouses[0];
  openWarehouse().catch(error=>note(error.message,'error'));
});
main.addEventListener('input',event=>{
  if(event.target.matches('[data-search]'))drawTasks();
});
main.addEventListener('change',event=>{
  if(event.target.matches('[data-live-level]')){floorLevel=Number(event.target.value)||1;drawFloor();return;}
  if(event.target.matches('[data-cancelled-order-pick]')){
    const opt=event.target.selectedOptions?.[0];
    const form=event.target.form;
    if(opt&&opt.value&&form){
      if(opt.dataset.skuId) form.elements.skuId.value=opt.dataset.skuId;
      if(opt.dataset.qty) form.elements.quantity.value=opt.dataset.qty;
      const ord=cancelledOrders.find(o=>o.id===opt.value);
      if(ord&&!form.elements.trackingReference.value) form.elements.trackingReference.value=ord.code;
    }
    return;
  }
  if(event.target.matches('[data-mode]')){mode=event.target.value;selected=null;selectedPutaway=null;load({cached:false}).catch(e=>note(e.message,'error'));return;}
  if(!event.target.matches('[data-warehouse]'))return;
  warehouse=user().warehouses.find(w=>w.id===event.target.value);
  history.replaceState(null,'',`?warehouse=${encodeURIComponent(warehouse.id)}`);openWarehouse().catch(e=>note(e.message,'error'));
});
main.addEventListener('click',async event=>{
  const binNode=event.target.closest('[data-live-bin]');
  if(binNode&&mode==='floor'){
    selectedFloorBinId=Number(binNode.dataset.liveBin);
    drawFloor();
    if(matchMedia('(max-width:760px)').matches||pdaFrame)main.querySelector('[data-confirm]')?.scrollIntoView({behavior:'smooth',block:'start'});
    return;
  }
  const button=event.target.closest('button');if(!button)return;
  try {
    if(button.dataset.liveMode){floorColorMode=button.dataset.liveMode;drawFloor();return;}
    if(button.hasAttribute('data-close-bin-detail')){selectedFloorBinId=null;drawFloor();return;}
    if(button.dataset.locateBin){
      const targetCode=button.dataset.locateBin.toUpperCase();
      mode='floor';
      main.querySelectorAll('[data-mode-tab]').forEach(el=>{const active=el.dataset.modeTab===mode;el.classList.toggle('active',active);el.setAttribute('aria-selected',String(active));});
      floorSnapshot=await account.request(base()+'live-floor').catch(()=>floorSnapshot);
      const found=(floorSnapshot?.bins||[]).find(b=>b.code.toUpperCase()===targetCode);
      if(found){selectedFloorBinId=found.id;floorLevel=found.level||1;}
      drawTasks();
      note(`Đang hiển thị vị trí ô ${targetCode} trên Sơ đồ kho ABC.`);
      return;
    }
    if(button.hasAttribute('data-login'))auth.open();
    if(button.dataset.switchStaff){
      button.disabled=true;
      try{await account.demoSwitch(button.dataset.switchStaff);note('Đã chuyển sang tài khoản nhân viên.');}
      catch(err){note(err.message,'error');button.disabled=false;}
      return;
    }
    if(button.hasAttribute('data-staff-logout')){
      button.disabled=true;
      try{await account.logOut();note('Đã đăng xuất khỏi máy PDA.');}
      catch(err){note(err.message,'error');button.disabled=false;}
      return;
    }
    if(button.hasAttribute('data-print-label')){window.print();return;}
    if(button.dataset.openLabel){const ord=(orderSnapshot?.items||[]).find(o=>o.id===button.dataset.openLabel);if(ord)await openLabel(ord,{reprint:false});return;}
    if(button.dataset.reprintLabel){const ord=(orderSnapshot?.items||[]).find(o=>o.id===button.dataset.reprintLabel);if(ord)await openLabel(ord,{reprint:true});return;}
    if(button.dataset.openDispatch){const ord=(orderSnapshot?.items||[]).find(o=>o.id===button.dataset.openDispatch);if(ord)openDispatch(ord);return;}
    if(button.dataset.modeTab){
      mode=button.dataset.modeTab;selected=null;selectedPutaway=null;selectedReturn=null;
      main.querySelectorAll('[data-mode-tab]').forEach(el=>{const active=el.dataset.modeTab===mode;el.classList.toggle('active',active);el.setAttribute('aria-selected',String(active));});
      main.querySelector('[data-confirm]').innerHTML='<div class="empty-icon">✓</div><h2>Sẵn sàng thao tác</h2><p>Chọn một mục từ danh sách bên trái để thao tác.</p>';
      await load({cached:false});return;
    }
    if(button.hasAttribute('data-refresh'))await load();
    if(button.hasAttribute('data-sound-toggle')){const muted=!scanAudio.muted;scanAudio.setMuted(muted);button.textContent=muted?'Sound: Off':'Sound: On';if(!muted)scanAudio.play('success');}
    if(button.hasAttribute('data-pda-toggle')){pdaFrame=!pdaFrame;main.classList.toggle('pda-frame',pdaFrame);button.textContent=pdaFrame?'PDA 410px: On':'PDA 410px: Off';}
    if(button.hasAttribute('data-offline-toggle')){
      simOffline=!simOffline;button.textContent=simOffline?'Offline sim: On':'Offline sim: Off';
      main.querySelector('[data-connection]').textContent=simOffline?'● Offline (Simulated)':'● Connected';
      if(simOffline)note('Offline simulation ON: confirmations will queue in IndexedDB on this device.','warning');
      else{note('Wi-Fi restored — syncing queued confirmations…');await sync({manual:true});}
    }
    if(button.dataset.countSku){const sku=countSkus.find(s=>s.id===Number(button.dataset.countSku));if(sku)openCountForm(sku);}
    if(button.dataset.openReturnCreate){openReturnCreateForm(button.dataset.openReturnCreate);return;}
    if(button.dataset.openReturnQc){const ret=returnItems.find(r=>r.id===button.dataset.openReturnQc);if(ret){await openReturnQcFormStaff(ret);drawReturns();}return;}
    if(button.dataset.openPack){const ord=(orderSnapshot?.items||[]).find(o=>o.id===button.dataset.openPack);if(ord)openPack(ord);return;}
    if(button.dataset.openShortage){const ord=(orderSnapshot?.items||[]).find(o=>o.id===button.dataset.openShortage);if(ord)await openShortage(ord,button.dataset.shortageTask||null);return;}
    if(button.hasAttribute('data-sync'))await sync({manual:true});
    if(button.dataset.task){const task=(snapshot?.items||[]).find(t=>t.id===Number(button.dataset.task))||(orderSnapshot?.items||[]).flatMap(o=>o.tasks||[]).find(t=>t.id===Number(button.dataset.task));if(task)openTask(task);}
    if(button.dataset.putaway){const item=putawaySnapshot?.items.find(i=>i.balanceId===Number(button.dataset.putaway));if(item)openPutaway(item);}
    if(button.hasAttribute('data-quick-scan')){
      const searchInput=main.querySelector('[data-search]');
      if(!searchInput)return;
      const before=searchInput.value;
      await scanInto(searchInput,document.querySelector('#scan-dialog'));
      const code=searchInput.value.trim();
      if(code&&code!==before){
        scanAudio.play('success');
        drawTasks();
        const upper=code.toUpperCase();
        if(mode==='tasks'&&snapshot?.items){
          const match=snapshot.items.find(t=>t.binCode.toUpperCase()===upper||t.skuCode.toUpperCase()===upper||t.orderCode.toUpperCase()===upper);
          if(match&&(match.assignedToId||warehouse.role==='manager')) openTask(match);
        }else if(mode==='putaway'&&putawaySnapshot?.items){
          const match=putawaySnapshot.items.find(i=>i.skuCode.toUpperCase()===upper||i.receivingCode.toUpperCase()===upper);
          if(match) openPutaway(match);
        }else if(mode==='count'&&countSkus.length){
          const match=countSkus.find(s=>s.code.toUpperCase()===upper);
          if(match) openCountForm(match);
        }else if(mode==='returns'&&returnItems.length){
          const match=returnItems.find(r=>r.code.toUpperCase()===upper||(r.trackingReference||'').toUpperCase()===upper);
          if(match&&(match.status==='received'||match.status==='rejected')) await openReturnQcFormStaff(match);
        }
        note(`Scanned code: ${code}`);
      }
      return;
    }
    if(button.dataset.camera){
      const target=main.querySelector(`[name="${button.dataset.camera}"]`);
      const before=target.value;
      await scanInto(target,document.querySelector('#scan-dialog'));
      if(target.value&&target.value!==before&&selected){
        const expected=button.dataset.camera==='binCode'?selected.binCode:selected.skuCode;
        scanAudio.play(target.value.trim().toUpperCase()===expected.toUpperCase()?'success':'error');
      }
    }
    if(button.hasAttribute('data-prev')||button.hasAttribute('data-next')){page=Math.max(0,page+(button.hasAttribute('data-next')?100:-100));await load();}
    if(button.dataset.reviewTask){
      await account.refresh();await load({cached:false});
      const row=(await queue.list()).find(r=>r.taskId===Number(button.dataset.reviewTask));
      if(row?.state==='blocked'){
        const task=snapshot?.items.find(t=>t.id===row.taskId);
        if(task){await store.remove(row.id);openTask(task);note('Review the latest task and scan again. The previous rejected confirmation was removed.','warning');}
        else note('This task is no longer pending or accessible. Ask your manager to review it; the rejected confirmation remains saved.','warning');
      }
    }
  } catch(error){note(error.message,'error');}
});
main.addEventListener('submit',async event=>{
  event.preventDefault();const form=event.target,button=form.querySelector('[type=submit]')||form.querySelector('button');
  if(form.matches('[data-staging]')){
    button.disabled=true;
    try{
      await account.request(base()+'inventory/locations',{method:'POST',data:{kind:'transit',code:form.elements.code.value.trim().toUpperCase()}});
      await load({cached:false});note('Staging location created. Pick confirmations are ready.');
    }catch(error){const message=form.querySelector('[data-form-error]');if(message)message.textContent=error.message;else note(error.message,'error');}
    finally{button.disabled=false;}
  }else if(form.matches('[data-complete]')){
    button.disabled=true;
    try {
      const fields=Object.fromEntries(new FormData(form));validateConfirmation(selected,fields);
      await queue.enqueue(selected,fields);scanAudio.play(navigator.onLine&&!simOffline?'success':'warning');note('Confirmation saved on this device. Waiting for server acceptance.');await queueView();await sync();
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;button.disabled=false;}
  }else if(form.matches('[data-complete-putaway]')){
    button.disabled=true;
    try{
      const fields=Object.fromEntries(new FormData(form));
      if(fields.skuCode.trim().toUpperCase()!==selectedPutaway.skuCode.toUpperCase())throw new Error('Mã SKU vừa nhập/quét không khớp với kiện hàng chờ cất.');
      const res=await account.request(base()+'staff/putaway',{method:'POST',data:{...fields,idempotencyKey:crypto.randomUUID()}});
      scanAudio.play('success');selectedPutaway=null;await load({cached:false});
      main.querySelector('[data-confirm]').innerHTML=`<div class="empty-icon">✓</div><h2>Đã cất hàng lên kệ</h2><p>Đã chuyển <strong>${fmtQty(res.quantity)} ${esc(res.skuCode)}</strong> vào ô <strong>${esc(res.binCode)}</strong> thành công.</p>`;
      note(`Đã cất ${fmtQty(res.quantity)} ${res.skuCode} vào ô ${res.binCode}.`);
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;button.disabled=false;}
  }else if(form.matches('[data-submit-count]')){
    button.disabled=true;
    try{
      const fields=Object.fromEntries(new FormData(form));
      const period=fields.period||'Kiểm kê định kỳ';
      const detail=(fields.reason||'').trim();
      const reason=detail?`[${period}] ${detail}`:`[${period}]`;
      const res=await account.request(base()+'inventory/count-proposals',{
        method:'POST',
        data:{skuId:Number(fields.skuId),locationId:Number(fields.locationId),countedQuantity:fields.countedQuantity,source:'cycle_count',reason}
      });
      scanAudio.play('success');
      note(res.matched?`${period}: Khớp hoàn toàn với tồn hệ thống (chênh lệch = 0).`:`${period}: Phát hiện chênh lệch (${fmtQty(res.proposal.varianceQty)}) — đã gửi Quản lý duyệt.`,res.matched?'':'warning');
      form.elements.countedQuantity.value='';
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }else if(form.matches('[data-staff-create-return]')){
    button.disabled=true;
    try{
      const f=Object.fromEntries(new FormData(form));
      const payload={code:f.code,kind:f.kind,carrier:f.carrier||'',trackingReference:f.trackingReference||'',reason:f.reason||'',lines:[{skuId:Number(f.skuId),quantity:f.quantity}]};
      if(f.orderId) payload.orderId=f.orderId;
      const created=await account.request(base()+'returns',{method:'POST',data:payload});
      scanAudio.play('success');
      returnItems=[created,...returnItems.filter(r=>r.id!==created.id)];
      await openReturnQcFormStaff(created);
      drawReturns();
      note(`Đã ghi nhận ${created.code}. Hoàn tất kiểm tra QC để gửi Quản lý duyệt.`);
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }else if(form.matches('[data-staff-submit-qc]')){
    button.disabled=true;
    try{
      const returnId=form.dataset.staffSubmitQc;
      const lines=[...form.querySelectorAll('[data-staff-qc-line]')].map(node=>({
        skuId:Number(node.dataset.staffQcLine),
        restockQty:node.querySelector('[name=restockQty]').value,
        damagedQty:node.querySelector('[name=damagedQty]').value,
        lostQty:node.querySelector('[name=lostQty]').value||'0',
        destinationLocationId:Number(node.querySelector('[name=destinationLocationId]').value)||null,
        qcNote:node.querySelector('[name=qcNote]').value||''
      }));
      const res=await account.request(base()+`returns/${returnId}/qc`,{
        method:'POST',
        data:{idempotencyKey:crypto.randomUUID(),reason:form.elements.reason?.value||'',lines}
      });
      scanAudio.play('success');
      selectedReturn=null;
      returnItems=returnItems.map(r=>r.id===res.id?res:r);
      main.querySelector('[data-confirm]').innerHTML=`<div class="empty-icon">✓</div><h2>QC submitted to Manager</h2><p><strong>${esc(res.code)}</strong> is now waiting for Manager approval. Once approved, inventory and the audit ledger will update automatically.</p>`;
      drawReturns();
      note(`QC for ${res.code} submitted to Manager for approval.`);
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }else if(form.matches('[data-complete-pack]')){
    button.disabled=true;
    try{
      const orderId=form.dataset.completePack;
      const packageCount=Math.max(1,parseInt(form.elements.packageCount.value,10)||1);
      const res=await account.request(base()+`staff/orders/${orderId}/pack`,{
        method:'POST',
        data:{packageCount},
      });
      scanAudio.play('success');
      await load({cached:false});
      const updated=(orderSnapshot?.items||[]).find(o=>o.id===orderId);
      note(`Đã xác nhận đóng gói đơn ${res.orderCode} (${packageCount} kiện). Chuyển sang bước In tem vận chuyển.`);
      if(updated) await openLabel(updated,{reprint:false});
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }else if(form.matches('[data-complete-dispatch]')){
    button.disabled=true;
    try{
      const orderId=form.dataset.completeDispatch;
      const scannedTracking=(form.elements.scannedTracking?.value||'').trim();
      const res=await account.request(base()+`staff/orders/${orderId}/dispatch`,{
        method:'POST',
        data:{scannedTracking},
      });
      scanAudio.play('success');
      selectedOrder=null;
      await load({cached:false});
      main.querySelector('[data-confirm]').innerHTML=`<div class="empty-icon">✓</div><h2>Đã xuất kho thành công ${esc(res.orderCode)}</h2><p>Đơn hàng (${esc(res.carrier)} · <strong>${esc(res.trackingReference)}</strong>) đã bàn giao cho ĐVVC, trừ tồn thực tế và đồng bộ sang trang Quản lý.</p>`;
      note(`Đã bàn giao xuất kho đơn ${res.orderCode} (${res.trackingReference}).`);
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }else if(form.matches('[data-submit-shortage]')){
    button.disabled=true;
    try{
      const orderId=form.dataset.submitShortage;
      const order=(orderSnapshot?.items||[]).find(o=>o.id===orderId);
      const taskId=Number(form.elements.taskId.value);
      const task=(order?.tasks||[]).find(t=>t.id===taskId);
      if(!order||!task)throw new Error('Không tìm thấy dòng hàng để báo thiếu.');
      const locs=(await account.request(base()+'inventory/locations')).items;
      const loc=locs.find(l=>l.code===task.binCode&&l.active);
      if(!loc)throw new Error(`Không tìm thấy ô kệ ${task.binCode}.`);
      const countedQty=String(form.elements.countedQuantity.value);
      const noteText=(form.elements.reason.value||'').trim();
      const res=await account.request(base()+'inventory/count-proposals',{
        method:'POST',
        data:{skuId:task.skuId,locationId:loc.id,countedQuantity:countedQty,source:'picking_shortage',reason:`Thiếu hàng đơn ${order.code} tại ${task.binCode}${noteText?` · ${noteText}`:''}`},
      });
      scanAudio.play('warning');
      await load({cached:false});
      main.querySelector('[data-confirm]').innerHTML=res.matched
        ? `<div class="empty-icon">✓</div><h2>Đã kiểm tra tồn kho</h2><p>Tồn hệ thống tại <strong>${esc(task.binCode)}</strong> đã khớp với số thực tế (${esc(countedQty)}).</p>`
        : `<div class="empty-icon">!</div><h2>Đã gửi báo thiếu hàng</h2><p>Đơn <strong>${esc(order.code)}</strong> · Ô <strong>${esc(task.binCode)}</strong> · SKU <strong>${esc(task.skuCode)}</strong> (Thực tế: ${esc(countedQty)}) đã được gửi lên mục <strong>Cần xử lý</strong> của Quản lý để duyệt đối soát.</p>`;
      note(res.matched?'Tồn hệ thống khớp số đếm thực tế.':'Đã gửi phiếu báo thiếu hàng cho Quản lý duyệt.','warning');
    }catch(error){scanAudio.play('error');form.querySelector('[data-form-error]').textContent=error.message;}
    finally{button.disabled=false;}
  }
});
// Scanner suffix Enter advances fields; it cannot accidentally submit a half-filled form.
main.addEventListener('keydown',event=>{
  if(event.key==='Enter'&&['binCode','skuCode','quantity'].includes(event.target.name)){
    event.preventDefault();
    if(selected&&event.target.name==='binCode')scanAudio.play(event.target.value.trim().toUpperCase()===selected.binCode.toUpperCase()?'success':'error');
    if(selected&&event.target.name==='skuCode')scanAudio.play(event.target.value.trim().toUpperCase()===selected.skuCode.toUpperCase()?'success':'error');
    const next={binCode:'skuCode',skuCode:'quantity',quantity:'stagingCode'}[event.target.name];
    event.target.form.elements[next].focus();
  }
});
window.addEventListener('online',()=>sync({manual:true}));
window.addEventListener('offline',()=>note('Offline · confirmations will stay on this device until reconnected.','warning'));
window.addEventListener('pagehide',()=>stopLive?.());
setInterval(()=>{if(!document.hidden&&navigator.onLine)sync();},12000);
try{await account.initialize(error=>note(error.message,'warning'));}catch(error){
  if(error.code==='NETWORK'){
    offlineUser=await store.loadProfile().catch(()=>null);
    warehouse=offlineUser?.warehouses.find(w=>w.id===new URLSearchParams(location.search).get('warehouse'))||offlineUser?.warehouses[0];
    if(warehouse)await openWarehouse().catch(()=>{});
    else renderShell();
  } else renderShell();
  note(error.message,'warning');
}
// When returning to Manager View in demo mode, restore Manager session automatically so `/` doesn't hit 403.
document.querySelector('.staff-nav-link')?.addEventListener('click',async event=>{
  if(demoEnabled&&warehouse?.role!=='manager'){
    event.preventDefault();
    const mgr=demoAccounts.find(a=>a.role==='manager');
    if(mgr){try{await account.demoSwitch(mgr.email);}catch{}}
    location.href='/';
  }
});
if('serviceWorker' in navigator)navigator.serviceWorker.register('/staff/sw.js',{scope:'/staff/'}).catch(()=>note('Offline page caching is unavailable; keep this page open during a connection loss.','warning'));

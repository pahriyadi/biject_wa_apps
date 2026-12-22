(function () {
  'use strict';

  const state = {
    basePath: '',
    user: null,
    tenant: null,
    activePage: '',
    qrPollTimer: null,
    orderPollTimer: null,
    orderAlertCount: 0,
    lastKnownOrderCount: null,
    selectedThreadJid: null,
    orderFilter: '',
    cachedPlans: [],
  };

  const ORDER_STATUS_META = {
    pending: { label: 'Pending', cls: 'badge-warn' },
    awaiting_payment: { label: 'Menunggu Bayar', cls: 'badge-warn' },
    awaiting_verification: { label: 'Perlu Verifikasi', cls: 'badge-info' },
    paid: { label: 'Lunas', cls: 'badge-ok' },
    shipped: { label: 'Dikirim', cls: 'badge-info' },
    completed: { label: 'Selesai', cls: 'badge-ok' },
    cancelled: { label: 'Dibatalkan', cls: 'badge-danger' },
  };

  // ================= UTILITIES =================
  function apiUrl(p) {
    return `${state.basePath}${p}`;
  }

  function uploadUrl(rel) {
    if (!rel) return '';
    return `${state.basePath}/uploads/${rel}`;
  }

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function rp(n) {
    return 'Rp' + Number(n || 0).toLocaleString('id-ID');
  }

  function fmtDate(val) {
    if (!val) return '-';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function fmtDateTime(val) {
    if (!val) return '-';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  async function api(path, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    };
    if (opts.body && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(apiUrl(path), opts);
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      const err = new Error(data.error || `Permintaan gagal (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
      reader.readAsDataURL(file);
    });
  }

  function waBadge(status) {
    if (status === 'connected') return '<span class="badge badge-ok">Terhubung</span>';
    if (status === 'qr_ready') return '<span class="badge badge-warn">Tunggu Scan QR</span>';
    if (status === 'connecting') return '<span class="badge badge-info">Menghubungkan</span>';
    return '<span class="badge badge-muted">Terputus</span>';
  }

  // ================= THEME =================
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('biject_theme', theme);
    const label = theme === 'dark' ? 'Mode Terang' : 'Mode Gelap';
    document.getElementById('theme-toggle-auth').textContent = label;
    document.getElementById('theme-toggle-app').textContent = label;
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  }

  // ================= MODAL =================
  function openModal(title, htmlContent) {
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-body').innerHTML = htmlContent;
    document.getElementById('modal-root').classList.remove('hidden');
  }

  function closeModal() {
    document.getElementById('modal-root').classList.add('hidden');
    document.getElementById('modal-body').innerHTML = '';
  }

  // ================= POLLING CLEANUP =================
  function stopQrPolling() {
    if (state.qrPollTimer) {
      clearInterval(state.qrPollTimer);
      state.qrPollTimer = null;
    }
  }

  function stopOrderPolling() {
    if (state.orderPollTimer) {
      clearInterval(state.orderPollTimer);
      state.orderPollTimer = null;
    }
  }

  async function refreshOrderBadge() {
    if (state.user?.role !== 'tenant') return;
    try {
      const data = await api('/api/tenant/dashboard');
      const count = Number(data?.orders?.need_verification || 0) || Number(data?.orders?.open_orders || 0);
      const prev = state.lastKnownOrderCount;
      state.lastKnownOrderCount = count;
      state.orderAlertCount = count;
      renderNav();
      if (prev !== null && count > prev) {
        const msg = Number(data?.orders?.need_verification || 0) > 0
          ? 'Bukti pembayaran baru masuk! Cek menu Pesanan Masuk.'
          : 'Pesanan baru masuk! Cek menu Pesanan Masuk.';
        showToast(msg);
      }
    } catch {
      // Ignore silent polling errors
    }
  }

  function startOrderPolling() {
    stopOrderPolling();
    if (state.user?.role !== 'tenant') return;
    refreshOrderBadge();
    state.orderPollTimer = setInterval(refreshOrderBadge, 20000);
  }

  function renderBarChartSvg(series, valueKey, formatVal) {
    if (!Array.isArray(series) || !series.length) {
      return '<div class="empty-state"><strong>Belum ada data grafik</strong>Grafik akan terisi otomatis saat ada transaksi.</div>';
    }
    const maxVal = Math.max(1, ...series.map((d) => Number(d[valueKey] || 0)));
    const w = 680;
    const h = 210;
    const padL = 56;
    const padR = 16;
    const padT = 18;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const barGap = 8;
    const barW = Math.max(10, Math.floor((plotW - barGap * (series.length - 1)) / series.length));

    const gridLines = [0, 0.5, 1].map((ratio) => {
      const y = padT + plotH * (1 - ratio);
      const label = formatVal ? formatVal(Math.round(maxVal * ratio)) : Math.round(maxVal * ratio);
      return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" class="chart-grid-line" />
              <text x="${padL - 8}" y="${y + 4}" text-anchor="end" class="chart-axis-text">${esc(label)}</text>`;
    }).join('');

    const bars = series.map((d, i) => {
      const val = Number(d[valueKey] || 0);
      const bh = Math.max(val > 0 ? 4 : 0, Math.round((val / maxVal) * plotH));
      const x = padL + i * (barW + barGap);
      const y = padT + plotH - bh;
      const showLabel = series.length <= 10 || i % 2 === 0 || i === series.length - 1;
      return `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" class="chart-bar"><title>${esc(d.label)}: ${esc(formatVal ? formatVal(val) : val)}</title></rect>
              ${showLabel ? `<text x="${x + barW / 2}" y="${h - 10}" text-anchor="middle" class="chart-axis-text">${esc(d.label)}</text>` : ''}`;
    }).join('');

    return `<div class="chart-wrap"><svg viewBox="0 0 ${w} ${h}" class="chart-svg" role="img" aria-label="Grafik batang">${gridLines}${bars}</svg></div>`;
  }

  function renderBreakdownBars(mapObj, labelResolver) {
    const entries = Object.entries(mapObj || {});
    if (!entries.length) {
      return '<div class="empty-state"><strong>Belum ada data</strong>Distribusi akan muncul setelah ada transaksi.</div>';
    }
    const total = Math.max(1, entries.reduce((s, [, v]) => s + Number(v || 0), 0));
    return `<div class="breakdown-list">${entries.map(([k, v]) => {
      const pct = Math.round((Number(v || 0) / total) * 100);
      const label = labelResolver ? labelResolver(k) : k;
      return `<div class="breakdown-item">
        <div class="breakdown-top"><span>${esc(label)}</span><span>${v} (${pct}%)</span></div>
        <div class="breakdown-track"><div class="breakdown-fill" style="width:${pct}%"></div></div>
      </div>`;
    }).join('')}</div>`;
  }

  // ================= NAVIGATION =================
  function getMenuItems() {
    if (state.user?.role === 'super_admin') {
      return [
        { id: 'admin-overview', label: 'Ringkasan Platform' },
        { id: 'admin-wa', label: 'WhatsApp Pemilik' },
        { id: 'admin-reports', label: 'Laporan Platform' },
        { id: 'admin-tenants', label: 'Akun UMKM' },
        { id: 'admin-plans', label: 'Paket Langganan' },
        { id: 'admin-invoices', label: 'Invoice & Tagihan' },
        { id: 'admin-couriers', label: 'Mitra Jasa Kirim' },
        { id: 'admin-ai', label: 'Pengaturan AI' },
        { id: 'admin-website', label: 'Pengaturan Website' },
        { id: 'admin-system', label: 'Sistem & Keamanan' },
        { id: 'admin-orders', label: 'Pesanan Global' },
      ];
    }
    return [
      { id: 'tenant-overview', label: 'Ringkasan Toko' },
      { id: 'tenant-wa', label: 'WhatsApp & QR' },
      { id: 'tenant-products', label: 'Katalog Produk' },
      { id: 'tenant-orders', label: 'Pesanan Masuk', badge: state.orderAlertCount },
      { id: 'tenant-reports', label: 'Laporan Penjualan' },
      { id: 'tenant-broadcast', label: 'Broadcast Promo' },
      { id: 'tenant-messages', label: 'Pesan & Simulasi' },
      { id: 'tenant-settings', label: 'Pengaturan Toko' },
    ];
  }

  function renderNav() {
    const list = document.getElementById('nav-list');
    const items = getMenuItems();
    list.innerHTML = items
      .map(
        (it) => `
        <li>
          <button type="button" class="nav-btn ${state.activePage === it.id ? 'active' : ''}" data-page="${it.id}">
            <span>${esc(it.label)}</span>
            ${it.badge > 0 ? `<span class="nav-badge">${it.badge}</span>` : ''}
          </button>
        </li>`
      )
      .join('');

    list.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('sidebar').classList.remove('open');
        navigate(btn.dataset.page);
      });
    });
  }

  function navigate(pageId) {
    stopQrPolling();
    state.activePage = pageId;
    renderNav();

    const item = getMenuItems().find((i) => i.id === pageId);
    document.getElementById('page-title').textContent = item ? item.label : 'Dashboard';
    const content = document.getElementById('main-content');
    content.innerHTML = '<div class="loading-state">Memuat data...</div>';

    if (pageId === 'admin-overview') return renderAdminOverview();
    if (pageId === 'admin-wa') return renderAdminWa();
    if (pageId === 'admin-reports') return renderAdminReports();
    if (pageId === 'admin-tenants') return renderAdminTenants();
    if (pageId === 'admin-plans') return renderAdminPlans();
    if (pageId === 'admin-invoices') return renderAdminInvoices();
    if (pageId === 'admin-couriers') return renderAdminCouriers();
    if (pageId === 'admin-ai') return renderAdminAiSettings();
    if (pageId === 'admin-website') return renderAdminWebsiteSettings();
    if (pageId === 'admin-system') return renderAdminSystemSettings();
    if (pageId === 'admin-orders') return renderAdminOrders();

    if (pageId === 'tenant-overview') return renderTenantOverview();
    if (pageId === 'tenant-wa') return renderTenantWa();
    if (pageId === 'tenant-products') return renderTenantProducts();
    if (pageId === 'tenant-orders') return renderTenantOrders();
    if (pageId === 'tenant-reports') return renderTenantReports();
    if (pageId === 'tenant-broadcast') return renderTenantBroadcast();
    if (pageId === 'tenant-messages') return renderTenantMessages();
    if (pageId === 'tenant-settings') return renderTenantSettings();
  }

  function showError(msg) {
    document.getElementById('main-content').innerHTML = `
      <div class="alert alert-error">${esc(msg)}</div>
      <button type="button" class="btn btn-outline" id="retry-btn">Coba Lagi</button>
    `;
    document.getElementById('retry-btn')?.addEventListener('click', () => navigate(state.activePage));
  }

  // ================= SUPER ADMIN PAGES =================
  async function renderAdminOverview() {
    try {
      const data = await api('/api/admin/overview');
      const statusBadge = document.getElementById('topbar-status');
      statusBadge.className = data.ai_configured ? 'badge badge-ok' : 'badge badge-warn';
      statusBadge.textContent = data.ai_configured ? 'Gemini AI Aktif' : 'AI Belum Diset';
      statusBadge.classList.remove('hidden');

      document.getElementById('main-content').innerHTML = `
        <div class="stat-row">
          <div class="stat-card">
            <div class="stat-label">Total Akun UMKM</div>
            <div class="stat-value">${data.total_tenants}</div>
            <div class="stat-note">${data.active_tenants} aktif, ${data.inactive_tenants} nonaktif/habis</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Sesi WA Aktif</div>
            <div class="stat-value">${data.active_wa_sessions} / ${data.max_active_tenants}</div>
            <div class="stat-note">Batas hemat RAM dari .env</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Balasan AI (${esc(data.period_ym)})</div>
            <div class="stat-value">${data.ai_replies_month}</div>
            <div class="stat-note">${data.non_ai_replies_month} balasan non-AI</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Pemakaian RAM Node.js</div>
            <div class="stat-value">${data.memory_rss_mb} MB</div>
            <div class="stat-note">${data.total_orders} pesanan, ${data.total_products} produk</div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Ringkasan Operasional Platform</h3>
              <p class="panel-sub">Total nilai pesanan tercatat: ${rp(data.gross_amount)}</p>
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-primary btn-sm" id="go-tenants">Kelola Akun UMKM</button>
              <button type="button" class="btn btn-outline btn-sm" id="go-invoices">Invoice</button>
              <a class="btn btn-outline btn-sm" href="${apiUrl('/api/admin/backup/json')}" download>Backup JSON</a>
            </div>
          </div>
          <p style="margin:0;color:var(--ink-muted);">
            Sesi WhatsApp tenant yang masa aktifnya habis atau disuspend akan otomatis diputus untuk menghemat memori server.
            ${data.ai_configured ? '' : 'Catatan: Isi <code>GEMINI_API_KEY</code> di file <code>.env</code> untuk mengaktifkan balasan AI.'}
          </p>
        </div>

        <div class="panel" id="expiring-panel">
          <div class="panel-head">
            <div>
              <h3>Tenant Akan Habis (&lt;= 3 Hari)</h3>
              <p class="panel-sub">Kirim pengingat perpanjangan ke nomor admin toko.</p>
            </div>
          </div>
          <div id="expiring-body" class="loading-state">Memeriksa masa aktif...</div>
        </div>
      `;
      document.getElementById('go-tenants').addEventListener('click', () => navigate('admin-tenants'));
      document.getElementById('go-invoices').addEventListener('click', () => navigate('admin-invoices'));

      try {
        const expRes = await api('/api/admin/expiring-tenants');
        const expList = expRes.tenants || [];
        const box = document.getElementById('expiring-body');
        if (!expList.length) {
          box.className = 'empty-state';
          box.innerHTML = '<strong>Semua langganan masih aman</strong>Belum ada akun UMKM yang akan habis dalam 3 hari ke depan.';
        } else {
          box.className = 'table-wrap';
          box.innerHTML = `
            <table>
              <thead><tr><th>Toko</th><th>Paket</th><th>Berakhir</th><th>Aksi</th></tr></thead>
              <tbody>
                ${expList.map((t) => `
                  <tr>
                    <td><strong>${esc(t.name)}</strong><div class="field-hint">${esc(t.owner_email || '-')}</div></td>
                    <td>${esc(t.plan_name)}</td>
                    <td>${fmtDate(t.expired_at)}</td>
                    <td><button type="button" class="btn btn-outline btn-sm" data-remind-tenant="${t.id}">Kirim Pengingat</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>`;
          box.querySelectorAll('[data-remind-tenant]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              try {
                const r = await api(`/api/admin/tenants/${btn.dataset.remindTenant}/remind-expiry`, { method: 'POST' });
                showToast(r.sent ? 'Pengingat terkirim ke WA toko.' : 'Pengingat dicatat (WA toko belum terhubung).');
              } catch (err) {
                showToast(err.message);
              }
            });
          });
        }
      } catch {
        // ignore secondary load error
      }
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminTenants() {
    try {
      const [tRes, pRes] = await Promise.all([api('/api/admin/tenants'), api('/api/admin/plans')]);
      state.cachedPlans = pRes.plans || [];
      const tenants = tRes.tenants || [];

      const rowsHtml = tenants.length
        ? tenants
            .map(
              (t) => `
          <tr>
            <td>
              <strong>${esc(t.name)}</strong><br>
              <span class="field-hint">${esc(t.owner_email || '-')}</span>
            </td>
            <td>${esc(t.plan_name)}</td>
            <td>
              ${t.is_active_subscription ? '<span class="badge badge-ok">Aktif</span>' : '<span class="badge badge-danger">' + (Number(t.is_suspended) === 1 ? 'Disuspend' : 'Habis') + '</span>'}
              <div class="field-hint">s/d ${fmtDate(t.expired_at)}</div>
            </td>
            <td>
              ${waBadge(t.live_wa_status)}
              <div class="field-hint">${esc(t.wa_number || '-')}</div>
            </td>
            <td>${t.product_count}/${t.max_products} produk<br><span class="field-hint">${t.ai_replies_month}/${t.max_ai_replies} AI</span></td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-outline btn-sm" data-action="edit-tenant" data-id="${t.id}">Kelola</button>
                <button type="button" class="btn btn-outline btn-sm" data-action="extend-tenant" data-id="${t.id}">+30 Hari</button>
                ${t.live_wa_status === 'connected' ? `<button type="button" class="btn btn-danger btn-sm" data-action="dc-tenant" data-id="${t.id}">Putus WA</button>` : ''}
              </div>
            </td>
          </tr>`
            )
            .join('')
        : '<tr><td colspan="6"><div class="empty-state"><strong>Belum ada akun UMKM</strong>Tambahkan akun pertama melalui tombol Tambah UMKM.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Daftar Tenant UMKM</h3>
              <p class="panel-sub">Kelola masa aktif, paket langganan, suspend, dan sesi WhatsApp.</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="add-tenant-btn">Tambah UMKM</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Toko & Email</th>
                  <th>Paket</th>
                  <th>Langganan</th>
                  <th>WhatsApp</th>
                  <th>Kuota</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('add-tenant-btn').addEventListener('click', () => openTenantCreateModal());
      document.querySelectorAll('[data-action="edit-tenant"]').forEach((btn) => {
        const tenant = tenants.find((x) => Number(x.id) === Number(btn.dataset.id));
        btn.addEventListener('click', () => openTenantEditModal(tenant));
      });
      document.querySelectorAll('[data-action="extend-tenant"]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/admin/tenants/${btn.dataset.id}`, { method: 'PUT', body: { extend_days: 30 } });
            showToast('Masa aktif diperpanjang 30 hari.');
            renderAdminTenants();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
      document.querySelectorAll('[data-action="dc-tenant"]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/admin/tenants/${btn.dataset.id}/disconnect`, { method: 'POST', body: { logout: false } });
            showToast('Sesi WA diputuskan.');
            renderAdminTenants();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    } catch (err) {
      showError(err.message);
    }
  }

  function openTenantCreateModal() {
    const planOptions = state.cachedPlans
      .map((p) => `<option value="${p.id}">${esc(p.name)} (${rp(p.price)} / ${p.duration_days} hr)</option>`)
      .join('');
    openModal(
      'Tambah Akun UMKM',
      `
      <form id="modal-tenant-create">
        <div class="field"><label>Nama Toko</label><input class="input" name="name" required placeholder="Nama toko UMKM"></div>
        <div class="form-grid-2">
          <div class="field"><label>Nama Pemilik</label><input class="input" name="owner_name" placeholder="Nama pemilik"></div>
          <div class="field"><label>No. HP / WA</label><input class="input" name="phone" placeholder="0812xxxxxxxx"></div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>Email Login</label><input class="input" type="email" name="email" required placeholder="toko@email.com"></div>
          <div class="field"><label>Kata Sandi Awal</label><input class="input" type="text" name="password" required value="umkm12345"></div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>Paket</label><select class="select" name="plan_id">${planOptions}</select></div>
          <div class="field"><label>Durasi Aktif (Hari)</label><input class="input" type="number" name="duration_days" min="1" value="30"></div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
          <button type="submit" class="btn btn-primary">Simpan Tenant</button>
        </div>
      </form>
      `
    );
    document.getElementById('m-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-tenant-create').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api('/api/admin/tenants', {
          method: 'POST',
          body: Object.fromEntries(fd.entries()),
        });
        closeModal();
        showToast('Tenant UMKM berhasil dibuat.');
        renderAdminTenants();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  function openTenantEditModal(tenant) {
    const planOptions = state.cachedPlans
      .map((p) => `<option value="${p.id}" ${Number(p.id) === Number(tenant.plan_id) ? 'selected' : ''}>${esc(p.name)}</option>`)
      .join('');
    const dateVal = tenant.expired_at ? new Date(tenant.expired_at).toISOString().slice(0, 10) : '';
    openModal(
      `Kelola ${tenant.name}`,
      `
      <form id="modal-tenant-edit">
        <div class="field"><label>Nama Toko</label><input class="input" name="name" value="${esc(tenant.name)}" required></div>
        <div class="form-grid-2">
          <div class="field"><label>Paket Langganan</label><select class="select" name="plan_id">${planOptions}</select></div>
          <div class="field"><label>Aktif Sampai</label><input class="input" type="date" name="expired_at" value="${dateVal}"></div>
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label>Status Akun</label>
            <select class="select" name="is_suspended">
              <option value="0" ${Number(tenant.is_suspended) === 0 ? 'selected' : ''}>Aktif</option>
              <option value="1" ${Number(tenant.is_suspended) === 1 ? 'selected' : ''}>Suspend (Matikan WA)</option>
            </select>
          </div>
          <div class="field"><label>Reset Kata Sandi (Opsional)</label><input class="input" type="text" name="new_password" placeholder="Kosongkan jika tetap"></div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
          <button type="submit" class="btn btn-primary">Simpan Perubahan</button>
        </div>
      </form>
      `
    );
    document.getElementById('m-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-tenant-edit').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = Object.fromEntries(fd.entries());
      body.is_suspended = body.is_suspended === '1';
      try {
        await api(`/api/admin/tenants/${tenant.id}`, { method: 'PUT', body });
        closeModal();
        showToast('Data tenant diperbarui.');
        renderAdminTenants();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  const PLAN_FEATURES = [
    { key: 'allow_ai', label: 'Mode AI Gemini', cls: 'badge-ok' },
    { key: 'allow_checkout', label: 'Checkout Otomatis', cls: 'badge-info' },
    { key: 'allow_reports', label: 'Laporan & Export CSV', cls: 'badge-ok' },
    { key: 'allow_variants_discount', label: 'Varian & Diskon', cls: 'badge-info' },
    { key: 'allow_local_shipping', label: 'Mitra Jasa Kirim', cls: 'badge-muted' },
    { key: 'allow_custom_persona', label: 'Kustom Persona AI', cls: 'badge-muted' },
    { key: 'allow_manual_reply', label: 'Balas Manual', cls: 'badge-muted' },
    { key: 'allow_broadcast', label: 'Broadcast Promo', cls: 'badge-warn' },
  ];

  async function renderAdminPlans() {
    try {
      const res = await api('/api/admin/plans');
      const plans = res.plans || [];
      state.cachedPlans = plans;

      const rowsHtml = plans
        .map((p) => {
          const badges = PLAN_FEATURES
            .filter((f) => Number(p[f.key] ?? 1) === 1)
            .map((f) => `<span class="badge ${f.cls}">${esc(f.label)}</span>`)
            .join(' ');
          return `
        <tr>
          <td>
            <strong>${esc(p.name)}</strong>
            <div class="field-hint">${esc(p.slug)}</div>
            ${p.description ? `<div class="field-hint" style="margin-top:4px;max-width:240px;">${esc(p.description)}</div>` : ''}
          </td>
          <td><strong>${rp(p.price)}</strong><div class="field-hint">/ ${p.duration_days} hari</div></td>
          <td>${p.max_products} produk<div class="field-hint">${p.max_ai_replies} AI / bln</div></td>
          <td><div style="display:flex;flex-wrap:wrap;gap:4px;">${badges || '<span class="field-hint">Tidak ada fitur aktif</span>'}</div></td>
          <td><button type="button" class="btn btn-outline btn-sm" data-edit-plan="${p.id}">Atur Paket</button></td>
        </tr>`;
        })
        .join('');

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Paket Langganan & Hak Fitur</h3>
              <p class="panel-sub">Atur harga, durasi, kuota, dan fitur apa saja yang didapat setiap paket.</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="add-plan-btn">Tambah Paket</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Paket & Deskripsi</th>
                  <th>Harga & Durasi</th>
                  <th>Kuota</th>
                  <th>Fitur Yang Didapat</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('add-plan-btn').addEventListener('click', () => openPlanModal(null));
      document.querySelectorAll('[data-edit-plan]').forEach((btn) => {
        const plan = plans.find((x) => Number(x.id) === Number(btn.dataset.editPlan));
        btn.addEventListener('click', () => openPlanModal(plan));
      });
    } catch (err) {
      showError(err.message);
    }
  }

  function openPlanModal(plan) {
    const isEdit = Boolean(plan);
    const featureToggles = PLAN_FEATURES.map((f) => {
      const checked = !plan
        ? f.key !== 'allow_broadcast'
        : Number(plan[f.key] ?? 1) === 1;
      return `
        <label class="switch-row" style="justify-content:space-between;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-sm);">
          <span style="font-size:13px;">${esc(f.label)}</span>
          <span class="switch">
            <input type="checkbox" name="${f.key}" ${checked ? 'checked' : ''}>
            <span class="switch-slider"></span>
          </span>
        </label>`;
    }).join('');

    openModal(
      isEdit ? `Atur Paket ${plan.name}` : 'Tambah Paket Baru',
      `
      <form id="modal-plan-form">
        <div class="form-grid-2">
          <div class="field"><label>Nama Paket</label><input class="input" name="name" value="${esc(plan?.name || '')}" required></div>
          <div class="field"><label>Harga (Rp)</label><input class="input" type="number" min="0" name="price" value="${plan?.price ?? 0}" required></div>
        </div>
        <div class="field"><label>Deskripsi / Ringkasan Benefit</label><textarea class="textarea" name="description" style="min-height:64px;" placeholder="Contoh: Cocok untuk toko baru dengan katalog hingga 25 produk.">${esc(plan?.description || '')}</textarea></div>
        <div class="form-grid-2">
          <div class="field"><label>Durasi (Hari)</label><input class="input" type="number" min="1" name="duration_days" value="${plan?.duration_days ?? 30}" required></div>
          <div class="field"><label>Maks. Produk</label><input class="input" type="number" min="1" name="max_products" value="${plan?.max_products ?? 25}" required></div>
        </div>
        <div class="field"><label>Kuota Balasan AI / Bulan</label><input class="input" type="number" min="0" name="max_ai_replies" value="${plan?.max_ai_replies ?? 300}" required></div>
        <div class="field">
          <label>Fitur Yang Didapat Paket Ini (ON / OFF)</label>
          <div class="form-grid-2" style="gap:8px;">${featureToggles}</div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Simpan Perubahan' : 'Buat Paket'}</button>
        </div>
      </form>
      `
    );
    document.getElementById('m-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-plan-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = {
        name: fd.get('name'),
        description: fd.get('description') || '',
        price: Number(fd.get('price')),
        duration_days: Number(fd.get('duration_days')),
        max_products: Number(fd.get('max_products')),
        max_ai_replies: Number(fd.get('max_ai_replies')),
      };
      PLAN_FEATURES.forEach((f) => {
        body[f.key] = fd.get(f.key) === 'on';
      });
      try {
        await api(isEdit ? `/api/admin/plans/${plan.id}` : '/api/admin/plans', {
          method: isEdit ? 'PUT' : 'POST',
          body,
        });
        closeModal();
        showToast(isEdit ? 'Paket & hak fitur diperbarui.' : 'Paket ditambahkan.');
        renderAdminPlans();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function renderAdminInvoices() {
    try {
      const [invRes, tRes, pRes] = await Promise.all([
        api('/api/admin/invoices'),
        api('/api/admin/tenants'),
        api('/api/admin/plans'),
      ]);
      const invoices = invRes.invoices || [];
      const tenants = tRes.tenants || [];
      const plans = pRes.plans || [];

      const rowsHtml = invoices.length
        ? invoices
            .map((inv) => {
              const badgeCls = inv.status === 'paid' ? 'badge-ok' : inv.status === 'cancelled' ? 'badge-danger' : 'badge-warn';
              const badgeLabel = inv.status === 'paid' ? 'Lunas' : inv.status === 'cancelled' ? 'Batal' : 'Belum Bayar';
              return `
              <tr>
                <td><strong>${esc(inv.invoice_code)}</strong><div class="field-hint">${fmtDateTime(inv.created_at)}</div></td>
                <td>${esc(inv.tenant_name)}</td>
                <td>${esc(inv.plan_name)} (${inv.duration_days} hr)</td>
                <td>${rp(inv.amount)}</td>
                <td><span class="badge ${badgeCls}">${badgeLabel}</span>${inv.paid_at ? `<div class="field-hint">${fmtDate(inv.paid_at)}</div>` : ''}</td>
                <td>${inv.status === 'unpaid' ? `<button type="button" class="btn btn-primary btn-sm" data-pay-inv="${inv.id}">Tandai Lunas</button>` : '-'}</td>
              </tr>`;
            })
            .join('')
        : '<tr><td colspan="6"><div class="empty-state"><strong>Belum ada invoice</strong>Buat invoice perpanjangan langganan pertama dari tombol Buat Invoice.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Invoice & Riwayat Langganan</h3>
              <p class="panel-sub">Menandai invoice lunas otomatis memperpanjang masa aktif tenant.</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="add-inv-btn">Buat Invoice</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Kode</th><th>Toko</th><th>Paket</th><th>Nominal</th><th>Status</th><th>Aksi</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('add-inv-btn').addEventListener('click', () => {
        const tOpts = tenants.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
        const pOpts = plans.map((p) => `<option value="${p.id}">${esc(p.name)} (${rp(p.price)} / ${p.duration_days} hr)</option>`).join('');
        openModal(
          'Buat Invoice Langganan',
          `
          <form id="modal-inv-form">
            <div class="field"><label>Toko UMKM</label><select class="select" name="tenant_id" required>${tOpts}</select></div>
            <div class="field"><label>Paket</label><select class="select" name="plan_id" required>${pOpts}</select></div>
            <div class="field"><label>Catatan (Opsional)</label><input class="input" name="notes" placeholder="Perpanjangan bulan ini"></div>
            <label style="display:inline-flex;align-items:center;gap:8px;font-weight:600;margin-bottom:8px;">
              <input type="checkbox" name="mark_paid" checked> Langsung tandai lunas & perpanjang masa aktif
            </label>
            <div class="modal-foot">
              <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
              <button type="submit" class="btn btn-primary">Simpan Invoice</button>
            </div>
          </form>
          `
        );
        document.getElementById('m-cancel').addEventListener('click', closeModal);
        document.getElementById('modal-inv-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          try {
            await api('/api/admin/invoices', {
              method: 'POST',
              body: {
                tenant_id: Number(fd.get('tenant_id')),
                plan_id: Number(fd.get('plan_id')),
                notes: fd.get('notes'),
                mark_paid: fd.get('mark_paid') === 'on',
              },
            });
            closeModal();
            showToast('Invoice berhasil dibuat.');
            renderAdminInvoices();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.querySelectorAll('[data-pay-inv]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await api(`/api/admin/invoices/${btn.dataset.payInv}/pay`, { method: 'PUT' });
            showToast('Invoice lunas & masa aktif tenant diperpanjang.');
            renderAdminInvoices();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminReports() {
    try {
      const data = await api('/api/admin/reports');
      const planMap = {};
      (data.plan_distribution || []).forEach((p) => { planMap[p.name] = p.count; });

      const topTenantsHtml = data.top_tenants.length
        ? data.top_tenants
            .map(
              (t) => `
            <tr>
              <td><strong>${esc(t.name)}</strong><div class="field-hint">Paket ${esc(t.plan_name)}</div></td>
              <td>${t.order_count} order</td>
              <td><strong>${rp(t.revenue)}</strong></td>
              <td>${t.ai_replies} balasan</td>
            </tr>`
            )
            .join('')
        : '<tr><td colspan="4"><div class="empty-state"><strong>Belum ada data tenant</strong>Performa toko UMKM akan tampil di sini.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="stat-row">
          <div class="stat-card">
            <div class="stat-label">Omzet Langganan (Lunas)</div>
            <div class="stat-value" style="font-size:20px;">${rp(data.subscriptions.paid_revenue)}</div>
            <div class="stat-note">${data.subscriptions.paid_invoices} invoice lunas</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Invoice Belum Bayar</div>
            <div class="stat-value">${data.subscriptions.unpaid_invoices}</div>
            <div class="stat-note">Perlu tindak lanjut</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Periode Laporan</div>
            <div class="stat-value" style="font-size:20px;">${esc(data.period_ym)}</div>
            <div class="stat-note">Grafik 14 hari terakhir</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Toko Terdaftar</div>
            <div class="stat-value">${(data.plan_distribution || []).reduce((s, p) => s + p.count, 0)}</div>
            <div class="stat-note">Tersebar di ${(data.plan_distribution || []).length} paket</div>
          </div>
        </div>

        <div class="two-col-wide">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Tren Pesanan Platform (14 Hari Terakhir)</h3>
                <p class="panel-sub">Total pesanan seluruh UMKM per hari.</p>
              </div>
            </div>
            ${renderBarChartSvg(data.daily_series, 'orders', (v) => `${v}`)}
          </div>
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Distribusi Paket Tenant</h3>
                <p class="panel-sub">Proporsi UMKM pada tiap paket langganan.</p>
              </div>
            </div>
            ${renderBreakdownBars(planMap)}
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Performa Tenant Teratas</h3>
              <p class="panel-sub">Diurutkan berdasarkan omzet lunas dan jumlah pesanan.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Toko UMKM</th><th>Pesanan</th><th>Omzet Lunas</th><th>AI Bulan Ini</th></tr></thead>
              <tbody>${topTenantsHtml}</tbody>
            </table>
          </div>
        </div>
      `;
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminCouriers() {
    try {
      const data = await api('/api/admin/shipping-partners');
      const partners = data.partners || [];
      const rowsHtml = partners.length
        ? partners
            .map(
              (sp) => `
            <tr>
              <td>
                <strong>${esc(sp.name)}</strong>
                ${sp.coverage_area ? `<div class="field-hint">Area: ${esc(sp.coverage_area)}</div>` : ''}
              </td>
              <td>${esc(sp.phone || '-')}</td>
              <td>
                ${sp.base_fee > 0 ? rp(sp.base_fee) : '-'}
                ${sp.fee_note ? `<div class="field-hint">${esc(sp.fee_note)}</div>` : ''}
              </td>
              <td>
                <label class="switch-row">
                  <span class="switch">
                    <input type="checkbox" data-toggle-courier="${sp.id}" ${Number(sp.is_active) === 1 ? 'checked' : ''}>
                    <span class="switch-slider"></span>
                  </span>
                  <span style="font-size:12px;">${Number(sp.is_active) === 1 ? 'ON' : 'OFF'}</span>
                </label>
              </td>
              <td>
                <div class="row-actions">
                  <button type="button" class="btn btn-outline btn-sm" data-edit-courier="${sp.id}">Ubah</button>
                  <button type="button" class="btn btn-danger btn-sm" data-del-courier="${sp.id}">Hapus</button>
                </div>
              </td>
            </tr>`
            )
            .join('')
        : '<tr><td colspan="5"><div class="empty-state"><strong>Belum ada mitra jasa kirim</strong>Tambahkan kurir daerah jika Anda sudah bekerja sama dengan jasa kirim lokal.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Status Fitur Kerja Sama Jasa Kirim Daerah</h3>
              <p class="panel-sub">Jika <strong>ON</strong>, mitra aktif otomatis tampil di modal Kirim/Resi UMKM dan dikenali oleh Chatbot AI.</p>
            </div>
            <label class="switch-row">
              <span class="switch">
                <input type="checkbox" id="global-shipping-toggle" ${data.enabled ? 'checked' : ''}>
                <span class="switch-slider"></span>
              </span>
              <span id="global-shipping-label">${data.enabled ? 'FITUR ON' : 'FITUR OFF'}</span>
            </label>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Daftar Mitra Jasa Kirim Daerah</h3>
              <p class="panel-sub">Setiap mitra memiliki tombol ON/OFF tersendiri.</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="add-courier-btn">Tambah Mitra Kirim</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Nama Mitra & Area</th><th>No. WA Kurir</th><th>Tarif Dasar</th><th>Status</th><th>Aksi</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('global-shipping-toggle').addEventListener('change', async (e) => {
        try {
          const r = await api('/api/admin/settings/local-shipping', {
            method: 'PUT',
            body: { enabled: e.target.checked },
          });
          document.getElementById('global-shipping-label').textContent = r.enabled ? 'FITUR ON' : 'FITUR OFF';
          showToast(r.enabled ? 'Fitur Mitra Jasa Kirim diaktifkan (ON).' : 'Fitur Mitra Jasa Kirim dinonaktifkan (OFF).');
        } catch (err) {
          e.target.checked = !e.target.checked;
          showToast(err.message);
        }
      });

      document.getElementById('add-courier-btn').addEventListener('click', () => openCourierModal(null));
      document.querySelectorAll('[data-edit-courier]').forEach((btn) => {
        const sp = partners.find((x) => Number(x.id) === Number(btn.dataset.editCourier));
        btn.addEventListener('click', () => openCourierModal(sp));
      });
      document.querySelectorAll('[data-toggle-courier]').forEach((chk) => {
        chk.addEventListener('change', async () => {
          try {
            await api(`/api/admin/shipping-partners/${chk.dataset.toggleCourier}`, {
              method: 'PUT',
              body: { is_active: chk.checked },
            });
            showToast(chk.checked ? 'Mitra diaktifkan (ON).' : 'Mitra dinonaktifkan (OFF).');
            renderAdminCouriers();
          } catch (err) {
            chk.checked = !chk.checked;
            showToast(err.message);
          }
        });
      });
      document.querySelectorAll('[data-del-courier]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!window.confirm('Hapus mitra jasa kirim ini?')) return;
          try {
            await api(`/api/admin/shipping-partners/${btn.dataset.delCourier}`, { method: 'DELETE' });
            showToast('Mitra dihapus.');
            renderAdminCouriers();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    } catch (err) {
      showError(err.message);
    }
  }

  function openCourierModal(sp) {
    const isEdit = Boolean(sp);
    openModal(
      isEdit ? `Ubah ${sp.name}` : 'Tambah Mitra Jasa Kirim',
      `
      <form id="modal-courier-form">
        <div class="field"><label>Nama Jasa Kirim</label><input class="input" name="name" value="${esc(sp?.name || '')}" required placeholder="Contoh: Kurir Daerah Express"></div>
        <div class="form-grid-2">
          <div class="field"><label>Area Layanan</label><input class="input" name="coverage_area" value="${esc(sp?.coverage_area || '')}" placeholder="Dalam kota & sekitar"></div>
          <div class="field"><label>No. WA Kurir / Dispatch</label><input class="input" name="phone" value="${esc(sp?.phone || '')}" placeholder="0812xxxxxxxx"></div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>Tarif Dasar (Rp)</label><input class="input" type="number" min="0" name="base_fee" value="${sp?.base_fee ?? 0}"></div>
          <div class="field"><label>Catatan Tarif</label><input class="input" name="fee_note" value="${esc(sp?.fee_note || '')}" placeholder="Contoh: mulai 10rb / 3km"></div>
        </div>
        <label class="switch-row" style="margin-bottom:8px;">
          <span class="switch">
            <input type="checkbox" name="is_active" ${!sp || Number(sp.is_active) === 1 ? 'checked' : ''}>
            <span class="switch-slider"></span>
          </span>
          <span>Mitra Aktif (ON)</span>
        </label>
        <div class="modal-foot">
          <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Simpan' : 'Tambahkan'}</button>
        </div>
      </form>
      `
    );
    document.getElementById('m-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-courier-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = {
        name: fd.get('name'),
        coverage_area: fd.get('coverage_area'),
        phone: fd.get('phone'),
        base_fee: Number(fd.get('base_fee') || 0),
        fee_note: fd.get('fee_note'),
        is_active: fd.get('is_active') === 'on',
      };
      try {
        await api(isEdit ? `/api/admin/shipping-partners/${sp.id}` : '/api/admin/shipping-partners', {
          method: isEdit ? 'PUT' : 'POST',
          body,
        });
        closeModal();
        showToast(isEdit ? 'Mitra diperbarui.' : 'Mitra ditambahkan.');
        renderAdminCouriers();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function renderAdminAiSettings() {
    try {
      const data = await api('/api/admin/settings/ai');
      const sourceLabel = data.source === 'database'
        ? 'Database (Override Dashboard)'
        : data.source === 'env'
          ? 'File .env Server'
          : 'Belum Diatur';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Pengaturan Gemini AI (Global Platform)</h3>
              <p class="panel-sub">Perubahan langsung berlaku tanpa perlu restart server.</p>
            </div>
            <span class="badge ${data.configured ? 'badge-ok' : 'badge-warn'}">${data.configured ? 'AI Aktif' : 'Belum Aktif'}</span>
          </div>
          <div class="form-grid-2" style="margin-bottom:16px;">
            <div class="stat-card" style="padding:12px 14px;">
              <div class="stat-label">Sumber Konfigurasi</div>
              <div style="font-weight:700;margin-top:4px;">${esc(sourceLabel)}</div>
            </div>
            <div class="stat-card" style="padding:12px 14px;">
              <div class="stat-label">API Key Aktif (Disamarkan)</div>
              <div style="font-weight:700;margin-top:4px;font-family:monospace;">${esc(data.api_key_masked || 'Kosong')}</div>
            </div>
          </div>

          <form id="admin-ai-form">
            <div class="field">
              <label>Gemini API Key Baru (kosongkan jika tidak diubah)</label>
              <input class="input" type="password" name="gemini_api_key" placeholder="AQ.... atau AIza...." autocomplete="off">
              <span class="field-hint">Key disimpan di tabel <code>platform_settings</code> dan tidak pernah dikirim penuh kembali ke browser.</span>
            </div>
            <div class="field">
              <label>Model Gemini</label>
              <input class="input" list="gemini-models" name="gemini_model" value="${esc(data.model || 'gemini-3.5-flash-lite')}" required>
              <datalist id="gemini-models">
                <option value="gemini-3.5-flash-lite"></option>
                <option value="gemini-3.5-flash"></option>
                <option value="gemini-2.5-flash"></option>
                <option value="gemini-2.0-flash"></option>
              </datalist>
              <span class="field-hint">Default direkomendasikan untuk hemat kuota UMKM: <code>gemini-3.5-flash-lite</code>.</span>
            </div>
            <div id="ai-test-result" class="alert hidden"></div>
            <div class="row-actions">
              <button type="submit" class="btn btn-primary">Simpan Pengaturan AI</button>
              <button type="button" class="btn btn-outline" id="ai-test-btn">Test Koneksi AI</button>
              ${data.source === 'database' ? '<button type="button" class="btn btn-danger" id="ai-clear-btn">Hapus Override DB</button>' : ''}
            </div>
          </form>
        </div>
      `;

      document.getElementById('admin-ai-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          await api('/api/admin/settings/ai', {
            method: 'PUT',
            body: {
              gemini_api_key: String(fd.get('gemini_api_key') || '').trim(),
              gemini_model: String(fd.get('gemini_model') || '').trim(),
            },
          });
          showToast('Pengaturan Gemini AI disimpan & langsung aktif.');
          renderAdminAiSettings();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('ai-test-btn').addEventListener('click', async () => {
        const box = document.getElementById('ai-test-result');
        const form = document.getElementById('admin-ai-form');
        const fd = new FormData(form);
        box.className = 'alert alert-warn';
        box.textContent = 'Menguji koneksi ke Gemini API...';
        box.classList.remove('hidden');
        try {
          const r = await api('/api/admin/settings/ai/test', {
            method: 'POST',
            body: {
              gemini_api_key: String(fd.get('gemini_api_key') || '').trim(),
              gemini_model: String(fd.get('gemini_model') || '').trim(),
            },
          });
          box.className = 'alert alert-ok';
          box.textContent = `Sukses! Model ${r.model} merespons "${r.reply}" dalam ${r.latency_ms} ms.`;
        } catch (err) {
          box.className = 'alert alert-error';
          box.textContent = `Gagal: ${err.message}`;
        }
      });

      document.getElementById('ai-clear-btn')?.addEventListener('click', async () => {
        if (!window.confirm('Hapus override DB dan kembali memakai nilai dari file .env?')) return;
        try {
          await api('/api/admin/settings/ai', { method: 'PUT', body: { clear_db_key: true } });
          showToast('Override DB dihapus, kembali ke .env.');
          renderAdminAiSettings();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  function applySiteBranding(site) {
    if (!site) return;
    state.site = site;
    const name = site.site_name || 'Biject WA';
    document.title = site.seo_title || name;

    if (site.site_favicon) {
      let link = document.querySelector('link[rel="icon"]');
      if (!link) {
        link = document.createElement('link');
        link.rel = 'icon';
        document.head.appendChild(link);
      }
      link.href = uploadUrl(site.site_favicon);
    }

    const brandMarks = document.querySelectorAll('.brand-mark');
    brandMarks.forEach((el) => {
      const box = el.querySelector('.brand-box');
      const textSpan = el.querySelector('span:last-child');
      if (textSpan) textSpan.textContent = name;
      if (box) {
        if (site.site_logo) {
          box.style.background = 'transparent';
          box.innerHTML = `<img src="${uploadUrl(site.site_logo)}" alt="${esc(name)}" style="width:100%;height:100%;object-fit:contain;border-radius:6px;">`;
        } else {
          box.style.background = '';
          const initials = name.split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || 'BW';
          box.textContent = initials;
        }
      }
    });

    const pitchH1 = document.querySelector('.auth-pitch h1');
    if (pitchH1 && site.site_tagline) pitchH1.textContent = site.site_tagline;
    const foot = document.querySelector('.auth-footnote');
    if (foot && site.footer_text) foot.textContent = site.footer_text;
  }

  async function renderAdminWebsiteSettings() {
    try {
      const res = await api('/api/admin/settings/website');
      const s = res.site || {};

      document.getElementById('main-content').innerHTML = `
        <form id="admin-website-form">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Identitas Dasar Website</h3>
                <p class="panel-sub">Nama, tagline, link domain, dan informasi kontak platform Anda.</p>
              </div>
              <div class="row-actions">
                <a class="btn btn-outline btn-sm" href="${apiUrl('/robots.txt')}" target="_blank" rel="noopener">robots.txt</a>
                <a class="btn btn-outline btn-sm" href="${apiUrl('/sitemap.xml')}" target="_blank" rel="noopener">sitemap.xml</a>
              </div>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Nama Website</label><input class="input" name="site_name" value="${esc(s.site_name || 'Biject WA')}" required></div>
              <div class="field"><label>Link / URL Website</label><input class="input" type="url" name="site_url" value="${esc(s.site_url || '')}" placeholder="https://bijectwa.com"></div>
            </div>
            <div class="field"><label>Tagline / Slogan (Halaman Login)</label><input class="input" name="site_tagline" value="${esc(s.site_tagline || '')}" placeholder="Asisten WhatsApp untuk toko UMKM..."></div>
            <div class="form-grid-2">
              <div class="field"><label>Email Kontak Support</label><input class="input" type="email" name="contact_email" value="${esc(s.contact_email || '')}" placeholder="support@bijectwa.com"></div>
              <div class="field"><label>No. WA Support Platform</label><input class="input" name="contact_phone" value="${esc(s.contact_phone || '')}" placeholder="0812xxxxxxxx"></div>
            </div>
            <div class="field"><label>Teks Footer</label><input class="input" name="footer_text" value="${esc(s.footer_text || '')}" placeholder="© 2026 Biject WA"></div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Logo, Favicon & Gambar Preview (OG)</h3>
                <p class="panel-sub">Unggah gambar PNG/JPEG/WebP maks. 3 MB.</p>
              </div>
            </div>
            <div class="form-grid-2">
              <div class="field">
                <label>Logo Website</label>
                <input class="input" type="file" accept="image/png,image/jpeg,image/webp" id="site-logo-input">
                ${s.site_logo ? `<div style="margin-top:8px;display:flex;align-items:center;gap:10px;"><img src="${uploadUrl(s.site_logo)}" alt="Logo" style="width:48px;height:48px;object-fit:contain;border:1px solid var(--border);border-radius:6px;background:#fff;"><button type="button" class="btn btn-danger btn-sm" id="remove-logo-btn">Hapus</button></div>` : ''}
              </div>
              <div class="field">
                <label>Favicon (Ikon Tab Browser)</label>
                <input class="input" type="file" accept="image/png,image/jpeg,image/webp" id="site-favicon-input">
                ${s.site_favicon ? `<div style="margin-top:8px;display:flex;align-items:center;gap:10px;"><img src="${uploadUrl(s.site_favicon)}" alt="Favicon" style="width:32px;height:32px;object-fit:contain;border:1px solid var(--border);border-radius:6px;background:#fff;"><button type="button" class="btn btn-danger btn-sm" id="remove-favicon-btn">Hapus</button></div>` : ''}
              </div>
            </div>
            <div class="field">
              <label>Gambar Open Graph (Preview Saat Link Dibagikan ke WA / Medsos)</label>
              <input class="input" type="file" accept="image/png,image/jpeg,image/webp" id="site-og-input">
              ${s.seo_og_image ? `<div style="margin-top:8px;display:flex;align-items:center;gap:10px;"><img src="${uploadUrl(s.seo_og_image)}" alt="OG Image" style="width:120px;height:63px;object-fit:cover;border:1px solid var(--border);border-radius:6px;"><button type="button" class="btn btn-danger btn-sm" id="remove-og-btn">Hapus</button></div>` : ''}
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>SEO (Optimasi Mesin Pencari Google)</h3>
                <p class="panel-sub">Disisipkan langsung dari server ke tag HTML agar mudah terindeks Google dan rapi saat dibagikan.</p>
              </div>
            </div>
            <div class="field"><label>Meta Title (Judul Google)</label><input class="input" id="seo-title-input" name="seo_title" value="${esc(s.seo_title || '')}" placeholder="Biject WA - Chatbot WhatsApp UMKM"></div>
            <div class="field"><label>Meta Description (Deskripsi Google, ideal 140-160 karakter)</label><textarea class="textarea" id="seo-desc-input" name="seo_description" placeholder="Jelaskan singkat layanan platform Anda...">${esc(s.seo_description || '')}</textarea></div>
            <div class="form-grid-2">
              <div class="field"><label>Meta Keywords (pisahkan koma)</label><input class="input" name="seo_keywords" value="${esc(s.seo_keywords || '')}" placeholder="chatbot whatsapp, saas umkm, order otomatis"></div>
              <div class="field">
                <label>Izin Pengindeksan (Robots)</label>
                <select class="select" name="seo_robots">
                  <option value="index, follow" ${!s.seo_robots || s.seo_robots === 'index, follow' ? 'selected' : ''}>index, follow (Izinkan Google)</option>
                  <option value="noindex, nofollow" ${s.seo_robots === 'noindex, nofollow' ? 'selected' : ''}>noindex, nofollow (Sembunyikan)</option>
                </select>
              </div>
            </div>

            <div style="border:1px solid var(--border);border-radius:var(--radius-sm);padding:12px 14px;background:var(--bg);margin-bottom:16px;">
              <div class="field-hint" style="margin-bottom:4px;">Pratinjau Tampilan di Pencarian Google:</div>
              <div id="seo-prev-url" style="font-size:12px;color:var(--accent);">${esc(s.site_url || window.location.origin)}</div>
              <div id="seo-prev-title" style="font-size:16px;font-weight:700;color:var(--info);">${esc(s.seo_title || s.site_name || 'Biject WA')}</div>
              <div id="seo-prev-desc" style="font-size:13px;color:var(--ink-muted);">${esc(s.seo_description || '')}</div>
            </div>

            <button type="submit" class="btn btn-primary">Simpan Pengaturan Website & SEO</button>
          </div>
        </form>
      `;

      document.getElementById('seo-title-input').addEventListener('input', (e) => {
        document.getElementById('seo-prev-title').textContent = e.target.value || 'Biject WA';
      });
      document.getElementById('seo-desc-input').addEventListener('input', (e) => {
        document.getElementById('seo-prev-desc').textContent = e.target.value;
      });

      const bindRemove = (btnId, field, label) => {
        document.getElementById(btnId)?.addEventListener('click', async () => {
          try {
            const r = await api('/api/admin/settings/website', { method: 'PUT', body: { [field]: true } });
            applySiteBranding(r.site);
            showToast(`${label} dihapus.`);
            renderAdminWebsiteSettings();
          } catch (err) {
            showToast(err.message);
          }
        });
      };
      bindRemove('remove-logo-btn', 'remove_logo', 'Logo');
      bindRemove('remove-favicon-btn', 'remove_favicon', 'Favicon');
      bindRemove('remove-og-btn', 'remove_og_image', 'Gambar OG');

      document.getElementById('admin-website-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = Object.fromEntries(fd.entries());
        try {
          const logoFile = document.getElementById('site-logo-input').files[0];
          const favFile = document.getElementById('site-favicon-input').files[0];
          const ogFile = document.getElementById('site-og-input').files[0];
          if (logoFile) body.logo_data_url = await readFileAsDataUrl(logoFile);
          if (favFile) body.favicon_data_url = await readFileAsDataUrl(favFile);
          if (ogFile) body.og_image_data_url = await readFileAsDataUrl(ogFile);

          const r = await api('/api/admin/settings/website', { method: 'PUT', body });
          applySiteBranding(r.site);
          showToast('Pengaturan website & SEO berhasil disimpan.');
          renderAdminWebsiteSettings();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminSystemSettings() {
    try {
      const data = await api('/api/admin/settings/system');
      const sys = data.system || {};
      const acc = data.account || {};
      const env = data.env_summary || {};
      const auditHtml = (data.audit || [])
        .map(
          (item) => `
          <tr>
            <td>${esc(item.label)}</td>
            <td style="width:130px;text-align:right;">
              <span class="badge ${item.ok ? 'badge-ok' : 'badge-warn'}">${item.ok ? 'AMAN' : 'PERINGATAN'}</span>
            </td>
          </tr>`
        )
        .join('');

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Audit Keamanan Real-Time</h3>
              <p class="panel-sub">Pemeriksaan aktif pada header HTTP, proteksi serangan, session secret, dan kredensial admin.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table><tbody>${auditHtml}</tbody></table>
          </div>
        </div>

        <form id="admin-sys-form">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Pengaturan Operasional Sistem</h3>
                <p class="panel-sub">Langsung aktif tanpa perlu membuka cPanel File Manager atau restart Node.js.</p>
              </div>
              <label class="switch-row">
                <span class="switch">
                  <input type="checkbox" name="allow_public_register" ${sys.allow_public_register ? 'checked' : ''}>
                  <span class="switch-slider"></span>
                </span>
                <span>Pendaftaran Mandiri UMKM</span>
              </label>
            </div>
            <div class="form-grid-2">
              <div class="field">
                <label>Batas Sesi WA Aktif Bersamaan (Hemat RAM)</label>
                <input class="input" type="number" min="1" max="100" name="max_active_tenants" value="${sys.max_active_tenants || 5}" required>
              </div>
              <div class="field">
                <label>Durasi Trial Otomatis Pendaftar Baru (Hari)</label>
                <input class="input" type="number" min="1" max="365" name="trial_days" value="${sys.trial_days || 5}" required>
              </div>
            </div>
            <div class="field">
              <label>Paket Awal Pendaftar Baru (Trial / Terbatas)</label>
              <select class="select" name="trial_plan_id">
                ${(data.plans || []).map((p) => `<option value="${p.id}" ${Number(sys.trial_plan_id) === Number(p.id) ? 'selected' : ''}>${esc(p.name)} (${p.max_products} produk, ${p.max_ai_replies} AI, ${rp(p.price)})</option>`).join('')}
              </select>
              <span class="field-hint">Atur batas kuota & fitur paket ini (misal 20 balasan AI) di menu <strong>Paket Langganan</strong>.</span>
            </div>
            <button type="submit" class="btn btn-primary">Simpan Pengaturan Sistem</button>
          </div>
        </form>

        <form id="admin-account-form">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Akun Super Admin</h3>
                <p class="panel-sub">Ubah nama, email, dan password Super Admin langsung dari database (disarankan ganti password default).</p>
              </div>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Nama Tampilan</label><input class="input" name="admin_name" value="${esc(acc.name || '')}" required></div>
              <div class="field"><label>Email Login Super Admin</label><input class="input" type="email" name="admin_email" value="${esc(acc.email || '')}" required></div>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Kata Sandi Saat Ini (wajib untuk ubah email/password)</label><input class="input" type="password" name="current_password" autocomplete="current-password"></div>
              <div class="field"><label>Kata Sandi Baru (min. 8 karakter, opsional)</label><input class="input" type="password" name="new_password" minlength="8" autocomplete="new-password"></div>
            </div>
            <button type="submit" class="btn btn-outline">Perbarui Akun Super Admin</button>
          </div>
        </form>

        <form id="admin-google-form">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Login Akun Google (OAuth 2.0)</h3>
                <p class="panel-sub">Siap dipakai begitu domain Anda aktif. Masukkan Client ID &amp; Secret dari Google Cloud Console.</p>
              </div>
              <label class="switch-row">
                <span class="switch">
                  <input type="checkbox" name="enabled" id="google-enabled-toggle">
                  <span class="switch-slider"></span>
                </span>
                <span id="google-enabled-label">OFF</span>
              </label>
            </div>
            <div class="field">
              <label>Authorized Redirect URI (salin ke Google Cloud Console)</label>
              <input class="input" id="google-redirect-uri" readonly value="Memuat...">
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Google Client ID</label><input class="input" name="client_id" id="google-client-id" placeholder="xxxx.apps.googleusercontent.com"></div>
              <div class="field"><label>Google Client Secret (kosongkan jika tidak diubah)</label><input class="input" type="password" name="client_secret" id="google-client-secret" placeholder="Belum diatur"></div>
            </div>
            <button type="submit" class="btn btn-primary">Simpan Login Google</button>
          </div>
        </form>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Ringkasan Environment Server (Read-Only)</h3>
              <p class="panel-sub">Variabel koneksi database (<code>DB_HOST</code>, <code>DB_USER</code>, <code>DB_PASS</code>, <code>DB_NAME</code>) dan <code>SESSION_SECRET</code> tetap berada di <code>.env</code> karena dibaca Node.js sebelum koneksi MySQL dimulai.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <tbody>
                <tr><td>Versi Node.js</td><td><code>${esc(env.node_version)}</code></td></tr>
                <tr><td>Mode Environment</td><td><code>${esc(env.env_mode)}</code></td></tr>
                <tr><td>Port / Base Path</td><td><code>${esc(env.port)}</code> / <code>${esc(env.base_path)}</code></td></tr>
                <tr><td>Host & Nama Database</td><td><code>${esc(env.db_host)}</code> / <code>${esc(env.db_name)}</code></td></tr>
              </tbody>
            </table>
          </div>
        </div>
      `;

      try {
        const gRes = await api('/api/admin/settings/google');
        document.getElementById('google-enabled-toggle').checked = Boolean(gRes.enabled);
        document.getElementById('google-enabled-label').textContent = gRes.active ? 'AKTIF' : (gRes.enabled ? 'BELUM LENGKAP' : 'OFF');
        document.getElementById('google-redirect-uri').value = gRes.redirect_uri || '';
        document.getElementById('google-client-id').value = gRes.client_id || '';
        document.getElementById('google-client-secret').placeholder = gRes.client_secret_masked ? `Tersimpan (${gRes.client_secret_masked})` : 'Belum diatur';
      } catch {
        // ignore secondary load error
      }

      document.getElementById('admin-google-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          const r = await api('/api/admin/settings/google', {
            method: 'PUT',
            body: {
              enabled: fd.get('enabled') === 'on',
              client_id: String(fd.get('client_id') || '').trim(),
              client_secret: String(fd.get('client_secret') || '').trim(),
            },
          });
          document.getElementById('google-enabled-label').textContent = r.active ? 'AKTIF' : (r.enabled ? 'BELUM LENGKAP' : 'OFF');
          document.getElementById('google-client-secret').value = '';
          document.getElementById('google-client-secret').placeholder = r.client_secret_masked ? `Tersimpan (${r.client_secret_masked})` : 'Belum diatur';
          showToast('Pengaturan Login Google disimpan.');
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('admin-sys-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          await api('/api/admin/settings/system', {
            method: 'PUT',
            body: {
              max_active_tenants: Number(fd.get('max_active_tenants')),
              trial_days: Number(fd.get('trial_days')),
              trial_plan_id: Number(fd.get('trial_plan_id')),
              allow_public_register: fd.get('allow_public_register') === 'on',
            },
          });
          showToast('Pengaturan operasional sistem disimpan.');
          renderAdminSystemSettings();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('admin-account-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          await api('/api/admin/settings/system', {
            method: 'PUT',
            body: {
              admin_name: fd.get('admin_name'),
              admin_email: fd.get('admin_email'),
              current_password: fd.get('current_password'),
              new_password: fd.get('new_password'),
            },
          });
          e.target.reset();
          showToast('Akun Super Admin diperbarui.');
          renderAdminSystemSettings();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminWa() {
    const content = document.getElementById('main-content');
    async function paint() {
      const data = await api('/api/admin/wa/status');
      const wa = data.wa;
      let qrHtml = '<div class="field-hint">Klik "Mulai & Tampilkan QR" untuk menautkan nomor WhatsApp Anda sebagai pemilik platform.</div>';
      if (wa.status === 'connected') {
        qrHtml = `<div><div class="badge badge-ok" style="margin-bottom:10px;">Terhubung</div><div><strong>${esc(wa.waNumber || '-')}</strong></div><p class="field-hint">Siap mengirim pengingat masa aktif & notifikasi platform ke UMKM.</p></div>`;
      } else if (wa.status === 'qr_ready' && wa.qrDataUrl) {
        qrHtml = `<div><img src="${wa.qrDataUrl}" alt="QR Code WhatsApp Pemilik"><p class="field-hint" style="margin:8px 0 0;">Buka WhatsApp di HP > Perangkat Tautan > Scan QR ini.</p></div>`;
      } else if (wa.status === 'connecting') {
        qrHtml = '<div class="field-hint">Menyiapkan sesi WhatsApp pemilik dan mengambil QR...</div>';
      }

      content.innerHTML = `
        <div class="panel">
          <div class="qr-layout">
            <div class="qr-frame">${qrHtml}</div>
            <div>
              <h3 style="margin:0 0 8px;">WhatsApp Pemilik Platform (Super Admin)</h3>
              <div style="margin-bottom:12px;">Status saat ini: ${waBadge(wa.status)}</div>
              ${wa.lastError ? `<div class="alert alert-warn">${esc(wa.lastError)}</div>` : ''}
              <p class="field-hint" style="margin-bottom:16px;">
                Sesi ini disimpan terpisah di <code>auth_sessions/admin_owner/</code> dan tidak bercampur dengan sesi UMKM. Dipakai untuk mengirim pengingat perpanjangan paket dan pesan langsung dari pemilik platform.
              </p>
              <div class="row-actions">
                <button type="button" class="btn btn-primary" id="awa-connect-btn" ${wa.status === 'connected' ? 'disabled' : ''}>Mulai & Tampilkan QR</button>
                <button type="button" class="btn btn-outline" id="awa-dc-btn" ${wa.status === 'disconnected' ? 'disabled' : ''}>Putuskan Sementara</button>
                <button type="button" class="btn btn-danger" id="awa-logout-btn">Logout & Hapus Sesi</button>
              </div>
            </div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Test Kirim Pesan dari WA Pemilik</h3>
              <p class="panel-sub">Pastikan status di atas sudah Terhubung sebelum mengirim.</p>
            </div>
          </div>
          <form id="awa-test-form">
            <div class="form-grid-2">
              <div class="field"><label>No. WhatsApp Tujuan</label><input class="input" name="phone" required placeholder="0812xxxxxxxx"></div>
              <div class="field"><label>Isi Pesan Uji</label><input class="input" name="text" required value="Halo! Ini pesan uji dari WhatsApp Pemilik Biject WA."></div>
            </div>
            <button type="submit" class="btn btn-outline" ${wa.status !== 'connected' ? 'disabled' : ''}>Kirim Pesan Uji</button>
          </form>
        </div>
      `;

      document.getElementById('awa-connect-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/admin/wa/connect', { method: 'POST' });
          showToast('Memulai sesi WhatsApp pemilik...');
          await paint();
          ensurePoll();
        } catch (err) {
          showToast(err.message);
        }
      });
      document.getElementById('awa-dc-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/admin/wa/disconnect', { method: 'POST' });
          showToast('Sesi WA pemilik diputuskan.');
          await paint();
        } catch (err) {
          showToast(err.message);
        }
      });
      document.getElementById('awa-logout-btn')?.addEventListener('click', async () => {
        if (!window.confirm('Yakin logout & hapus sesi QR WhatsApp pemilik?')) return;
        try {
          await api('/api/admin/wa/logout', { method: 'POST' });
          showToast('Sesi WA pemilik dihapus.');
          await paint();
        } catch (err) {
          showToast(err.message);
        }
      });
      document.getElementById('awa-test-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          await api('/api/admin/wa/send-test', {
            method: 'POST',
            body: { phone: fd.get('phone'), text: fd.get('text') },
          });
          showToast('Pesan uji berhasil terkirim dari WA pemilik.');
        } catch (err) {
          showToast(err.message);
        }
      });

      if (wa.status === 'connecting' || wa.status === 'qr_ready') {
        ensurePoll();
      } else {
        stopQrPolling();
      }
    }

    function ensurePoll() {
      if (state.qrPollTimer) return;
      state.qrPollTimer = setInterval(() => {
        if (state.activePage !== 'admin-wa') return stopQrPolling();
        paint().catch(() => {});
      }, 2500);
    }

    try {
      await paint();
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderAdminOrders() {
    try {
      const res = await api('/api/admin/orders');
      const orders = res.orders || [];
      const rowsHtml = orders.length
        ? orders
            .map((o) => {
              const meta = ORDER_STATUS_META[o.status] || { label: o.status, cls: 'badge-muted' };
              return `
              <tr>
                <td><strong>${esc(o.order_code)}</strong><div class="field-hint">${fmtDateTime(o.created_at)}</div></td>
                <td>${esc(o.tenant_name)}</td>
                <td>${esc(o.customer_name)}<div class="field-hint">${esc(o.customer_phone)}</div></td>
                <td>${rp(o.total_amount)}<div class="field-hint">${esc(o.payment_method)}</div></td>
                <td><span class="badge ${meta.cls}">${meta.label}</span></td>
              </tr>`;
            })
            .join('')
        : '<tr><td colspan="5"><div class="empty-state"><strong>Belum ada pesanan</strong>Pesanan dari seluruh toko UMKM akan muncul di sini.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Pesanan Lintas Tenant</h3>
              <p class="panel-sub">Menampilkan hingga 100 transaksi terbaru di platform.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Kode Order</th><th>Toko</th><th>Pembeli</th><th>Total</th><th>Status</th></tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;
    } catch (err) {
      showError(err.message);
    }
  }

  // ================= TENANT (UMKM) PAGES =================
  async function renderTenantOverview() {
    try {
      const data = await api('/api/tenant/dashboard');
      state.tenant = data.tenant;
      const topBadge = document.getElementById('topbar-status');
      topBadge.className = data.wa.status === 'connected' ? 'badge badge-ok' : 'badge badge-muted';
      topBadge.textContent = data.wa.status === 'connected' ? `WA: ${data.wa.waNumber || 'Aktif'}` : 'WA Belum Terhubung';
      topBadge.classList.remove('hidden');

      const prodPct = data.products.max_products ? Math.min(100, Math.round((data.products.total / data.products.max_products) * 100)) : 0;
      const aiPct = data.usage.max_ai_replies ? Math.min(100, Math.round((data.usage.ai_replies / data.usage.max_ai_replies) * 100)) : 0;

      document.getElementById('main-content').innerHTML = `
        ${!data.tenant.is_active_subscription ? '<div class="alert alert-error">Masa aktif langganan toko Anda telah habis atau disuspend. Hubungi Super Admin untuk memperpanjang agar bot WA aktif kembali.</div>' : ''}
        <div class="stat-row">
          <div class="stat-card">
            <div class="stat-label">Status WhatsApp</div>
            <div class="stat-value" style="font-size:18px;">${waBadge(data.wa.status)}</div>
            <div class="stat-note">${esc(data.wa.waNumber || data.tenant.wa_number || 'Belum scan QR')}</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Pesanan Terbuka</div>
            <div class="stat-value">${data.orders.open_orders}</div>
            <div class="stat-note">${data.orders.need_verification} perlu verifikasi bukti</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Pendapatan Lunas</div>
            <div class="stat-value" style="font-size:20px;">${rp(data.orders.paid_revenue)}</div>
            <div class="stat-note">Total ${data.orders.total} pesanan</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Paket ${esc(data.tenant.plan_name)}</div>
            <div class="stat-value" style="font-size:18px;">s/d ${fmtDate(data.tenant.expired_at)}</div>
            <div class="stat-note">${data.ai_configured ? 'Gemini AI siap' : 'Mode menu cadangan aktif'}</div>
          </div>
        </div>

        <div class="form-grid-2">
          <div class="panel">
            <div class="panel-head">
              <h3>Kuota Produk</h3>
              <button type="button" class="btn btn-outline btn-sm" id="ov-prod">Kelola Katalog</button>
            </div>
            <strong>${data.products.total} dari ${data.products.max_products} produk</strong>
            <div class="progress-track"><div class="progress-fill" style="width:${prodPct}%"></div></div>
          </div>
          <div class="panel">
            <div class="panel-head">
              <h3>Kuota Balasan AI (${esc(data.usage.period_ym)})</h3>
              <button type="button" class="btn btn-outline btn-sm" id="ov-sim">Uji Simulator Bot</button>
            </div>
            <strong>${data.usage.ai_replies} dari ${data.usage.max_ai_replies} balasan AI</strong>
            <div class="field-hint">${data.usage.non_ai_replies} balasan menu/non-AI bulan ini.</div>
            <div class="progress-track"><div class="progress-fill" style="width:${aiPct}%"></div></div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Benefit Paket ${esc(data.tenant.plan_name)}</h3>
              <p class="panel-sub">${esc(data.tenant.plan_description || 'Daftar fitur yang termasuk pada paket aktif toko Anda.')}</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="ov-upgrade">Tingkatkan Paket</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${PLAN_FEATURES.map((f) => {
              const ok = Number(data.tenant[f.key] ?? 1) === 1;
              return `<span class="badge ${ok ? 'badge-ok' : 'badge-muted'}">${ok ? 'Aktif: ' : 'Terkunci: '}${esc(f.label)}</span>`;
            }).join('')}
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <h3>Langkah Awal Toko</h3>
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-sm" id="ov-wa">Hubungkan WhatsApp</button>
            <button type="button" class="btn btn-outline btn-sm" id="ov-orders">Cek Pesanan Masuk</button>
            <button type="button" class="btn btn-outline btn-sm" id="ov-settings">Atur Rekening & QRIS</button>
          </div>
        </div>
      `;

      document.getElementById('ov-upgrade').addEventListener('click', openUpgradeModal);
      document.getElementById('ov-prod').addEventListener('click', () => navigate('tenant-products'));
      document.getElementById('ov-sim').addEventListener('click', () => navigate('tenant-messages'));
      document.getElementById('ov-wa').addEventListener('click', () => navigate('tenant-wa'));
      document.getElementById('ov-orders').addEventListener('click', () => navigate('tenant-orders'));
      document.getElementById('ov-settings').addEventListener('click', () => navigate('tenant-settings'));
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderTenantWa() {
    const content = document.getElementById('main-content');
    async function paint() {
      const data = await api('/api/tenant/wa/status');
      const wa = data.wa;
      let qrHtml = '<div class="field-hint">Klik "Mulai & Tampilkan QR" untuk menautkan WhatsApp toko Anda.</div>';
      if (wa.status === 'connected') {
        qrHtml = `<div><div class="badge badge-ok" style="margin-bottom:10px;">Terhubung</div><div><strong>${esc(wa.waNumber || data.wa_number || '-')}</strong></div><p class="field-hint">Bot siap menerima pesan pembeli.</p></div>`;
      } else if (wa.status === 'qr_ready' && wa.qrDataUrl) {
        qrHtml = `<div><img src="${wa.qrDataUrl}" alt="QR Code WhatsApp"><p class="field-hint" style="margin:8px 0 0;">Buka WhatsApp di HP > Perangkat Tautan > Scan QR ini.</p></div>`;
      } else if (wa.status === 'connecting') {
        qrHtml = '<div class="field-hint">Menyiapkan sesi WhatsApp dan mengambil QR...</div>';
      }

      content.innerHTML = `
        <div class="panel">
          <div class="qr-layout">
            <div class="qr-frame">${qrHtml}</div>
            <div>
              <h3 style="margin:0 0 8px;">Koneksi WhatsApp Toko</h3>
              <div style="margin-bottom:12px;">Status saat ini: ${waBadge(wa.status)}</div>
              ${wa.lastError ? `<div class="alert alert-warn">${esc(wa.lastError)}</div>` : ''}
              ${!data.is_active_subscription ? '<div class="alert alert-error">Langganan toko tidak aktif. Perpanjang terlebih dahulu untuk menghubungkan WA.</div>' : ''}
              <p class="field-hint" style="margin-bottom:16px;">
                Sesi disimpan terpisah di server sehingga tidak bercampur dengan toko lain. Mode hemat RAM (<code>syncFullHistory: false</code>) aktif otomatis.
              </p>
              <div class="row-actions">
                <button type="button" class="btn btn-primary" id="wa-connect-btn" ${wa.status === 'connected' || !data.is_active_subscription ? 'disabled' : ''}>Mulai & Tampilkan QR</button>
                <button type="button" class="btn btn-outline" id="wa-dc-btn" ${wa.status === 'disconnected' ? 'disabled' : ''}>Putuskan Sementara</button>
                <button type="button" class="btn btn-danger" id="wa-logout-btn">Logout & Hapus Sesi</button>
              </div>
            </div>
          </div>
        </div>
      `;

      document.getElementById('wa-connect-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/tenant/wa/connect', { method: 'POST' });
          showToast('Memulai sesi WhatsApp...');
          await paint();
          ensureQrPoll();
        } catch (err) {
          showToast(err.message);
        }
      });
      document.getElementById('wa-dc-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/tenant/wa/disconnect', { method: 'POST' });
          showToast('Koneksi WA diputuskan.');
          await paint();
        } catch (err) {
          showToast(err.message);
        }
      });
      document.getElementById('wa-logout-btn')?.addEventListener('click', async () => {
        if (!window.confirm('Yakin ingin logout dan menghapus sesi QR tersimpan?')) return;
        try {
          await api('/api/tenant/wa/logout', { method: 'POST' });
          showToast('Sesi WA berhasil dihapus.');
          await paint();
        } catch (err) {
          showToast(err.message);
        }
      });

      if (wa.status === 'connecting' || wa.status === 'qr_ready') {
        ensureQrPoll();
      } else {
        stopQrPolling();
      }
    }

    function ensureQrPoll() {
      if (state.qrPollTimer) return;
      state.qrPollTimer = setInterval(() => {
        if (state.activePage !== 'tenant-wa') return stopQrPolling();
        paint().catch(() => {});
      }, 2500);
    }

    try {
      await paint();
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderTenantProducts() {
    try {
      const res = await api('/api/tenant/products');
      const products = res.products || [];
      const rowsHtml = products.length
        ? products
            .map(
              (p) => {
                let variants = [];
                try { variants = JSON.parse(p.variants_json || '[]'); } catch { variants = []; }
                const hasDisc = Number(p.discount_price) > 0 && Number(p.discount_price) < Number(p.price);
                return `
          <tr>
            <td>
              ${p.image_url ? `<img class="thumb" src="${uploadUrl(p.image_url)}" alt="${esc(p.name)}">` : '<div class="thumb">Foto</div>'}
            </td>
            <td>
              <strong>${esc(p.name)}</strong>
              ${p.sku ? `<div class="field-hint">SKU: ${esc(p.sku)}</div>` : ''}
              ${variants.length ? `<div class="field-hint">Varian: ${esc(variants.join(', '))}</div>` : ''}
            </td>
            <td>
              ${hasDisc ? `<span style="text-decoration:line-through;color:var(--ink-muted);font-size:12px;">${rp(p.price)}</span><br><strong>${rp(p.discount_price)}</strong>` : rp(p.price)} / ${esc(p.unit)}
            </td>
            <td>${p.stock} ${esc(p.unit)}</td>
            <td>${Number(p.is_active) ? '<span class="badge badge-ok">Aktif</span>' : '<span class="badge badge-muted">Nonaktif</span>'}</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-outline btn-sm" data-edit-prod="${p.id}">Ubah</button>
                <button type="button" class="btn btn-danger btn-sm" data-del-prod="${p.id}">Hapus</button>
              </div>
            </td>
          </tr>`;
              }
            )
            .join('')
        : '<tr><td colspan="6"><div class="empty-state"><strong>Belum ada produk</strong>Tambahkan produk pertama agar bot bisa menjawab harga dan menerima pesanan.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Katalog Produk</h3>
              <p class="panel-sub">Bot AI dan menu angka membaca katalog ini secara real-time.</p>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="add-prod-btn">Tambah Produk</button>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Foto</th><th>Produk</th><th>Harga</th><th>Stok</th><th>Status</th><th>Aksi</th></tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('add-prod-btn').addEventListener('click', () => openProductModal(null));
      document.querySelectorAll('[data-edit-prod]').forEach((btn) => {
        const prod = products.find((x) => Number(x.id) === Number(btn.dataset.editProd));
        btn.addEventListener('click', () => openProductModal(prod));
      });
      document.querySelectorAll('[data-del-prod]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!window.confirm('Hapus produk ini dari katalog?')) return;
          try {
            await api(`/api/tenant/products/${btn.dataset.delProd}`, { method: 'DELETE' });
            showToast('Produk dihapus.');
            renderTenantProducts();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    } catch (err) {
      showError(err.message);
    }
  }

  function openProductModal(prod) {
    const isEdit = Boolean(prod);
    let existingVariants = '';
    if (prod?.variants_json) {
      try { existingVariants = JSON.parse(prod.variants_json).join(', '); } catch { existingVariants = ''; }
    }
    openModal(
      isEdit ? `Ubah ${prod.name}` : 'Tambah Produk Baru',
      `
      <form id="modal-prod-form">
        <div class="field"><label>Nama Produk</label><input class="input" name="name" value="${esc(prod?.name || '')}" required placeholder="Contoh: Keripik Pisang Coklat"></div>
        <div class="form-grid-2">
          <div class="field"><label>Harga Normal (Rp)</label><input class="input" type="number" min="0" name="price" value="${prod?.price ?? ''}" required placeholder="15000"></div>
          <div class="field"><label>Harga Promo / Diskon (Rp, opsional)</label><input class="input" type="number" min="0" name="discount_price" value="${prod?.discount_price || ''}" placeholder="Kosongkan jika tidak promo"></div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>SKU (Opsional)</label><input class="input" name="sku" value="${esc(prod?.sku || '')}" placeholder="KPC-01"></div>
          <div class="field"><label>Varian (pisahkan koma)</label><input class="input" name="variants" value="${esc(existingVariants)}" placeholder="Original, Pedas, Coklat"></div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>Stok</label><input class="input" type="number" min="0" name="stock" value="${prod?.stock ?? 0}" required></div>
          <div class="field"><label>Satuan</label><input class="input" name="unit" value="${esc(prod?.unit || 'pcs')}" required placeholder="pcs / bungkus / kg"></div>
        </div>
        <div class="field"><label>Deskripsi Singkat</label><textarea class="textarea" name="description" placeholder="Berat, rasa, atau catatan produk">${esc(prod?.description || '')}</textarea></div>
        <div class="field">
          <label>Foto Produk (PNG/JPG/WebP, maks 3 MB)</label>
          <input class="input" type="file" accept="image/png,image/jpeg,image/webp" id="prod-file-input">
        </div>
        <label style="display:inline-flex;align-items:center;gap:8px;font-weight:600;">
          <input type="checkbox" name="is_active" ${!prod || Number(prod.is_active) ? 'checked' : ''}> Tampilkan di katalog bot
        </label>
        <div class="modal-foot">
          <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Simpan' : 'Tambahkan'}</button>
        </div>
      </form>
      `
    );
    document.getElementById('m-cancel').addEventListener('click', closeModal);
    document.getElementById('modal-prod-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = {
        name: fd.get('name'),
        sku: fd.get('sku'),
        price: Number(fd.get('price')),
        discount_price: fd.get('discount_price') ? Number(fd.get('discount_price')) : null,
        variants: fd.get('variants') || '',
        stock: Number(fd.get('stock')),
        unit: fd.get('unit'),
        description: fd.get('description'),
        is_active: fd.get('is_active') === 'on',
      };
      const file = document.getElementById('prod-file-input').files[0];
      try {
        if (file) {
          body.image_data_url = await readFileAsDataUrl(file);
        }
        await api(isEdit ? `/api/tenant/products/${prod.id}` : '/api/tenant/products', {
          method: isEdit ? 'PUT' : 'POST',
          body,
        });
        closeModal();
        showToast(isEdit ? 'Produk diperbarui.' : 'Produk ditambahkan.');
        renderTenantProducts();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function renderTenantOrders() {
    try {
      const query = state.orderFilter ? `?status=${encodeURIComponent(state.orderFilter)}` : '';
      const res = await api(`/api/tenant/orders${query}`);
      const orders = res.orders || [];

      const filters = [
        { k: '', l: 'Semua' },
        { k: 'awaiting_payment', l: 'Menunggu Bayar' },
        { k: 'awaiting_verification', l: 'Perlu Verifikasi' },
        { k: 'paid', l: 'Lunas' },
        { k: 'shipped', l: 'Dikirim' },
        { k: 'completed', l: 'Selesai' },
      ];

      const rowsHtml = orders.length
        ? orders
            .map((o) => {
              let items = [];
              try { items = JSON.parse(o.items_json || '[]'); } catch { items = []; }
              const itemText = items.map((i) => `${esc(i.name)} x${i.qty}`).join(', ');
              const meta = ORDER_STATUS_META[o.status] || { label: o.status, cls: 'badge-muted' };
              const statusOpts = Object.entries(ORDER_STATUS_META)
                .map(([k, v]) => `<option value="${k}" ${o.status === k ? 'selected' : ''}>${v.label}</option>`)
                .join('');
              return `
              <tr>
                <td><strong>${esc(o.order_code)}</strong><div class="field-hint">${fmtDateTime(o.created_at)}</div></td>
                <td>
                  <strong>${esc(o.customer_name)}</strong>
                  <div class="field-hint">${esc(o.customer_phone)}</div>
                  <div class="field-hint">${esc(o.address)}</div>
                </td>
                <td>${itemText || '-'}<div class="field-hint">${esc(o.payment_method)}</div></td>
                <td><strong>${rp(o.total_amount)}</strong></td>
                <td>
                  <span class="badge ${meta.cls}">${meta.label}</span>
                  ${o.proof_file ? `<div style="margin-top:4px;"><a href="${uploadUrl(o.proof_file)}" target="_blank" rel="noopener">Lihat Bukti</a></div>` : ''}
                  ${o.courier || o.tracking_number ? `<div class="field-hint">${esc(o.courier || '')} ${esc(o.tracking_number || '')}</div>` : ''}
                </td>
                <td>
                  <div class="row-actions" style="margin-bottom:6px;">
                    ${o.status === 'awaiting_verification' || o.status === 'awaiting_payment' ? `<button type="button" class="btn btn-primary btn-sm" data-quick-paid="${o.id}">Lunas</button>` : ''}
                    ${o.status === 'awaiting_verification' ? `<button type="button" class="btn btn-danger btn-sm" data-quick-reject="${o.id}">Tolak Bukti</button>` : ''}
                    ${o.status === 'paid' || o.status === 'pending' ? `<button type="button" class="btn btn-outline btn-sm" data-quick-ship="${o.id}">Kirim / Resi</button>` : ''}
                  </div>
                  <select class="select" style="min-height:32px;padding:4px 8px;min-width:136px;font-size:12px;" data-order-status="${o.id}">
                    ${statusOpts}
                  </select>
                </td>
              </tr>`;
            })
            .join('')
        : '<tr><td colspan="6"><div class="empty-state"><strong>Belum ada pesanan</strong>Pesanan dari chatbot checkout atau simulator akan masuk ke tabel ini.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Pesanan Masuk</h3>
              <p class="panel-sub">Verifikasi bukti transfer dan perbarui status pengiriman.</p>
            </div>
            <div class="filter-pills">
              ${filters.map((f) => `<button type="button" class="pill-btn ${state.orderFilter === f.k ? 'active' : ''}" data-filter="${f.k}">${f.l}</button>`).join('')}
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Kode</th><th>Pembeli & Alamat</th><th>Item</th><th>Total</th><th>Status & Bukti</th><th>Ubah Status</th></tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.querySelectorAll('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.orderFilter = btn.dataset.filter;
          renderTenantOrders();
        });
      });
      document.querySelectorAll('[data-quick-paid]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const r = await api(`/api/tenant/orders/${btn.dataset.quickPaid}/status`, { method: 'PUT', body: { status: 'paid' } });
            showToast(r.notified_wa ? 'Pesanan LUNAS & notif terkirim ke WA.' : 'Pesanan ditandai LUNAS.');
            refreshOrderBadge();
            renderTenantOrders();
          } catch (err) { showToast(err.message); }
        });
      });
      document.querySelectorAll('[data-quick-reject]').forEach((btn) => {
        btn.addEventListener('click', () => {
          openModal(
            'Tolak Bukti Pembayaran',
            `
            <form id="modal-reject-form">
              <div class="field"><label>Alasan Penolakan (dikirim ke WA pembeli)</label><textarea class="textarea" name="reason" required placeholder="Contoh: Nominal transfer kurang atau foto bukti kurang jelas."></textarea></div>
              <div class="modal-foot">
                <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
                <button type="submit" class="btn btn-danger">Tolak & Minta Ulang</button>
              </div>
            </form>
            `
          );
          document.getElementById('m-cancel').addEventListener('click', closeModal);
          document.getElementById('modal-reject-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
              await api(`/api/tenant/orders/${btn.dataset.quickReject}/status`, {
                method: 'PUT',
                body: { status: 'awaiting_payment', reject_reason: fd.get('reason') },
              });
              closeModal();
              showToast('Bukti ditolak & alasan dikirim ke pembeli.');
              refreshOrderBadge();
              renderTenantOrders();
            } catch (err) { showToast(err.message); }
          });
        });
      });
      document.querySelectorAll('[data-quick-ship]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          let partnerOptions = '';
          try {
            const spRes = await api('/api/tenant/shipping-partners');
            if (spRes.enabled && spRes.partners?.length) {
              partnerOptions = `
                <div class="field">
                  <label>Pilih Mitra Jasa Kirim Daerah (Opsional)</label>
                  <select class="select" id="local-partner-pick">
                    <option value="">-- Ketik kurir manual --</option>
                    ${spRes.partners.map((sp) => `<option value="${esc(sp.name)}">${esc(sp.name)}${sp.coverage_area ? ' (' + esc(sp.coverage_area) + ')' : ''}</option>`).join('')}
                  </select>
                </div>`;
            }
          } catch {
            // ignore optional lookup error
          }
          openModal(
            'Kirim Pesanan & Input Resi',
            `
            <form id="modal-ship-form">
              ${partnerOptions}
              <div class="field"><label>Kurir / Ekspedisi</label><input class="input" id="ship-courier-input" name="courier" required placeholder="Contoh: J&T / JNE / Maxim"></div>
              <div class="field"><label>Nomor Resi (Opsional)</label><input class="input" name="tracking_number" placeholder="JP1234567890"></div>
              <div class="modal-foot">
                <button type="button" class="btn btn-outline" id="m-cancel">Batal</button>
                <button type="submit" class="btn btn-primary">Simpan & Kirim Info WA</button>
              </div>
            </form>
            `
          );
          document.getElementById('local-partner-pick')?.addEventListener('change', (e) => {
            if (e.target.value) document.getElementById('ship-courier-input').value = e.target.value;
          });
          document.getElementById('m-cancel').addEventListener('click', closeModal);
          document.getElementById('modal-ship-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            try {
              const r = await api(`/api/tenant/orders/${btn.dataset.quickShip}/status`, {
                method: 'PUT',
                body: { status: 'shipped', courier: fd.get('courier'), tracking_number: fd.get('tracking_number') },
              });
              closeModal();
              showToast(r.notified_wa ? 'Resi tersimpan & terkirim ke WA pembeli.' : 'Status Dikirim & resi tersimpan.');
              refreshOrderBadge();
              renderTenantOrders();
            } catch (err) { showToast(err.message); }
          });
        });
      });
      document.querySelectorAll('[data-order-status]').forEach((sel) => {
        sel.addEventListener('change', async () => {
          try {
            const res = await api(`/api/tenant/orders/${sel.dataset.orderStatus}/status`, {
              method: 'PUT',
              body: { status: sel.value },
            });
            if (res.notified_wa) {
              showToast('Status diperbarui & notifikasi terkirim ke WA pembeli.');
            } else if (res.notify_reason === 'simulator_logged') {
              showToast('Status diperbarui & notif tercatat di chat simulasi.');
            } else if (res.notify_reason === 'unchanged') {
              showToast('Status pesanan tetap.');
            } else {
              showToast('Status diperbarui (WA belum terhubung, notif dicatat di riwayat).');
            }
            refreshOrderBadge();
            renderTenantOrders();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderTenantReports() {
    const today = new Date().toISOString().slice(0, 10);
    const defaultFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const fromVal = state.reportFrom || defaultFrom;
    const toVal = state.reportTo || today;
    try {
      const data = await api(`/api/tenant/reports?from=${encodeURIComponent(fromVal)}&to=${encodeURIComponent(toVal)}`);
      const topHtml = data.top_products.length
        ? data.top_products.map((p) => `<tr><td><strong>${esc(p.name)}</strong></td><td>${p.qty}</td><td>${rp(p.revenue)}</td></tr>`).join('')
        : '<tr><td colspan="3"><div class="empty-state"><strong>Belum ada penjualan lunas</strong>Ubah rentang tanggal atau selesaikan pesanan terlebih dahulu.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Filter Periode Laporan</h3>
              <p class="panel-sub">Menghitung transaksi berstatus Lunas, Dikirim, dan Selesai.</p>
            </div>
            <div class="row-actions">
              <input class="input" style="min-height:36px;width:auto;" type="date" id="rep-from" value="${esc(data.from)}">
              <input class="input" style="min-height:36px;width:auto;" type="date" id="rep-to" value="${esc(data.to)}">
              <button type="button" class="btn btn-primary btn-sm" id="rep-apply">Terapkan</button>
              <a class="btn btn-outline btn-sm" href="${apiUrl(`/api/tenant/reports/export.csv?from=${encodeURIComponent(data.from)}&to=${encodeURIComponent(data.to)}`)}" download>Export CSV</a>
            </div>
          </div>
        </div>

        <div class="stat-row">
          <div class="stat-card"><div class="stat-label">Pendapatan Lunas</div><div class="stat-value" style="font-size:20px;">${rp(data.summary.paid_revenue)}</div></div>
          <div class="stat-card"><div class="stat-label">Pesanan Lunas</div><div class="stat-value">${data.summary.paid_orders}</div></div>
          <div class="stat-card"><div class="stat-label">Total Semua Order</div><div class="stat-value">${data.summary.total_orders}</div></div>
          <div class="stat-card"><div class="stat-label">Dibatalkan</div><div class="stat-value">${data.summary.cancelled_orders}</div></div>
        </div>

        <div class="two-col-wide">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Grafik Omzet Harian</h3>
                <p class="panel-sub">Penjualan lunas pada periode terpilih.</p>
              </div>
            </div>
            ${renderBarChartSvg(data.daily_series || [], 'revenue', (v) => v >= 1000 ? `${Math.round(v / 1000)}rb` : `${v}`)}
          </div>
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Metode Pembayaran</h3>
                <p class="panel-sub">Preferensi bayar pembeli toko Anda.</p>
              </div>
            </div>
            ${renderBreakdownBars(data.by_payment || {})}
          </div>
        </div>

        <div class="two-col-wide">
          <div class="panel">
            <div class="panel-head"><h3>Produk Terlaris</h3></div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Produk</th><th>Qty Terjual</th><th>Omzet</th></tr></thead>
                <tbody>${topHtml}</tbody>
              </table>
            </div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>Ringkasan Status Pesanan</h3></div>
            ${renderBreakdownBars(data.by_status || {}, (k) => ORDER_STATUS_META[k]?.label || k)}
          </div>
        </div>
      `;

      document.getElementById('rep-apply').addEventListener('click', () => {
        state.reportFrom = document.getElementById('rep-from').value;
        state.reportTo = document.getElementById('rep-to').value;
        renderTenantReports();
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function openUpgradeModal() {
    try {
      const res = await api('/api/tenant/plans');
      const plans = res.plans || [];
      const contactPhone = String(state.site?.contact_phone || '').replace(/[^\d]/g, '');
      const waIntl = contactPhone.startsWith('0') ? '62' + contactPhone.slice(1) : contactPhone;
      const cardsHtml = plans
        .map((p) => {
          const isCurr = Number(p.id) === Number(state.tenant?.plan_id);
          const feats = PLAN_FEATURES
            .filter((f) => Number(p[f.key] ?? 1) === 1)
            .map((f) => `<span class="badge badge-ok" style="margin:2px 2px 0 0;">${esc(f.label)}</span>`)
            .join('');
          const waHref = waIntl
            ? `https://wa.me/${waIntl}?text=${encodeURIComponent(`Halo Admin, saya ingin upgrade toko ${state.tenant?.name || ''} ke paket ${p.name}.`)}`
            : '';
          return `
            <div style="border:1px solid ${isCurr ? 'var(--accent)' : 'var(--border)'};border-radius:var(--radius-md);padding:14px;margin-bottom:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <strong>${esc(p.name)} ${isCurr ? '<span class="badge badge-info">Paket Anda</span>' : ''}</strong>
                <strong>${p.price > 0 ? rp(p.price) : 'Gratis'} / ${p.duration_days} hr</strong>
              </div>
              ${p.description ? `<div class="field-hint" style="margin:4px 0;">${esc(p.description)}</div>` : ''}
              <div class="field-hint" style="margin-bottom:6px;">Kuota: ${p.max_products} produk | ${p.max_ai_replies} balasan AI</div>
              <div>${feats}</div>
              ${!isCurr && waHref ? `<div style="margin-top:8px;"><a class="btn btn-primary btn-sm" href="${waHref}" target="_blank" rel="noopener">Ajukan Upgrade via WA</a></div>` : ''}
            </div>`;
        })
        .join('');
      openModal('Pilihan Paket Langganan', `${cardsHtml}<div class="modal-foot"><button type="button" class="btn btn-outline" id="m-cancel">Tutup</button></div>`);
      document.getElementById('m-cancel').addEventListener('click', closeModal);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function renderTenantBroadcast() {
    try {
      const data = await api('/api/tenant/broadcasts');
      const customers = data.customers || [];
      const histHtml = data.broadcasts.length
        ? data.broadcasts
            .map(
              (b) => `
            <tr>
              <td><strong>${esc(b.title)}</strong><div class="field-hint">${fmtDateTime(b.created_at)}</div></td>
              <td>${esc(b.message).slice(0, 80)}</td>
              <td>${b.sent_count}/${b.total_targets} terkirim (${b.failed_count} gagal)</td>
              <td><span class="badge ${b.status === 'completed' ? 'badge-ok' : 'badge-info'}">${esc(b.status)}</span></td>
            </tr>`
            )
            .join('')
        : '<tr><td colspan="4"><div class="empty-state"><strong>Belum ada riwayat broadcast</strong>Kirim promo ke database pelanggan yang tersimpan otomatis.</div></td></tr>';

      const custHtml = customers.length
        ? customers
            .map(
              (c) => `
            <tr>
              <td><strong>${esc(c.name || '-')}</strong></td>
              <td>${esc(c.phone)}</td>
              <td><span class="badge ${c.source === 'order' ? 'badge-ok' : 'badge-info'}">${c.source === 'order' ? 'Pernah Order' : 'Chat'}</span></td>
              <td>${c.total_orders || 0} order</td>
              <td>${fmtDateTime(c.last_chat_at)}</td>
            </tr>`
            )
            .join('')
        : '<tr><td colspan="5"><div class="empty-state"><strong>Belum ada pelanggan tersimpan</strong>Setiap orang yang chat atau beli via WA otomatis masuk ke tabel ini.</div></td></tr>';

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Broadcast Promo & Database Pelanggan</h3>
              <p class="panel-sub">Tersimpan otomatis: <strong>${data.target_count} kontak</strong> dari semua chat & pesanan (jeda aman 2.5 detik/pesan).</p>
            </div>
            ${!data.allow_broadcast ? '<button type="button" class="btn btn-primary btn-sm" id="bc-upgrade-btn">Upgrade ke Business</button>' : ''}
          </div>
          ${!data.allow_broadcast ? `<div class="alert alert-warn">Fitur Broadcast & akses Database Pelanggan khusus paket <strong>Business</strong> (paket Anda saat ini: ${esc(data.plan_name || '-')}). Kontak pelanggan Anda tetap tercatat otomatis di belakang layar.</div>` : ''}
          <form id="bc-form">
            <div class="field"><label>Judul Kampanye</label><input class="input" name="title" required placeholder="Contoh: Promo Akhir Pekan" ${!data.allow_broadcast ? 'disabled' : ''}></div>
            <div class="field"><label>Isi Pesan Promo</label><textarea class="textarea" name="message" required placeholder="Halo Kak! Spesial akhir pekan ada diskon keripik pisang. Balas menu untuk order." ${!data.allow_broadcast ? 'disabled' : ''}></textarea></div>
            <button type="submit" class="btn btn-primary" ${!data.allow_broadcast || data.target_count === 0 ? 'disabled' : ''}>Kirim Broadcast</button>
          </form>
        </div>

        ${data.allow_broadcast ? `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Database Pelanggan Otomatis</h3>
              <p class="panel-sub">Otomatis terisi dari setiap chat masuk dan pesanan WhatsApp.</p>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Nama</th><th>No. WhatsApp</th><th>Sumber</th><th>Total Order</th><th>Terakhir Chat</th></tr></thead>
              <tbody>${custHtml}</tbody>
            </table>
          </div>
        </div>` : ''}

        <div class="panel">
          <div class="panel-head"><h3>Riwayat Broadcast</h3></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Kampanye</th><th>Cuplikan Pesan</th><th>Hasil</th><th>Status</th></tr></thead>
              <tbody>${histHtml}</tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('bc-upgrade-btn')?.addEventListener('click', openUpgradeModal);
      document.getElementById('bc-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!window.confirm(`Kirim broadcast ke ${data.target_count} kontak pelanggan?`)) return;
        const fd = new FormData(e.target);
        try {
          await api('/api/tenant/broadcasts', { method: 'POST', body: Object.fromEntries(fd.entries()) });
          showToast('Broadcast sedang dikirim di background.');
          renderTenantBroadcast();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderTenantMessages() {
    try {
      const res = await api('/api/tenant/messages');
      const threads = res.threads || [];
      if (!state.selectedThreadJid && threads.length > 0) {
        state.selectedThreadJid = threads[0].customer_jid;
      }

      document.getElementById('main-content').innerHTML = `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Simulasi Bot (Uji Alur AI & Checkout)</h3>
              <p class="panel-sub">Coba kirim pesan seperti pembeli untuk menguji katalog, balasan AI, dan checkout tanpa scan QR.</p>
            </div>
          </div>
          <form id="sim-form" class="chat-input-bar" style="border-top:0;padding:0;">
            <input class="input" id="sim-input" placeholder="Contoh: halo, ada produk apa saja? atau ketik 1" required>
            <button type="submit" class="btn btn-primary">Kirim Simulasi</button>
          </form>
        </div>

        <div class="chat-layout">
          <div class="thread-list" id="thread-list">
            ${threads.length
              ? threads
                  .map(
                    (t) => `
                <button type="button" class="thread-item ${state.selectedThreadJid === t.customer_jid ? 'active' : ''}" data-jid="${esc(t.customer_jid)}">
                  <span class="thread-name">${esc(t.customer_name)}</span>
                  <span class="thread-preview">${esc(t.last_body)}</span>
                </button>`
                  )
                  .join('')
              : '<div class="empty-state"><strong>Belum ada percakapan</strong>Coba kirim pesan melalui kotak simulasi di atas.</div>'}
          </div>
          <div class="chat-box">
            <div class="chat-head">
              <span id="chat-active-title">${state.selectedThreadJid ? esc(state.selectedThreadJid) : 'Pilih Percakapan'}</span>
            </div>
            <div class="chat-messages" id="chat-messages">
              <div class="empty-state">Pilih percakapan di sebelah kiri.</div>
            </div>
            <form id="manual-reply-form" class="chat-input-bar">
              <input class="input" id="manual-reply-input" placeholder="Balas manual via WhatsApp (jika WA terhubung)" ${!state.selectedThreadJid ? 'disabled' : ''}>
              <button type="submit" class="btn btn-outline" ${!state.selectedThreadJid ? 'disabled' : ''}>Kirim Manual</button>
            </form>
          </div>
        </div>
      `;

      async function loadThread(jid) {
        if (!jid) return;
        const msgRes = await api(`/api/tenant/messages?customer_jid=${encodeURIComponent(jid)}`);
        const msgs = msgRes.messages || [];
        const box = document.getElementById('chat-messages');
        if (!msgs.length) {
          box.innerHTML = '<div class="empty-state">Belum ada pesan pada percakapan ini.</div>';
          return;
        }
        box.innerHTML = msgs
          .map(
            (m) => `
          <div class="bubble ${m.direction === 'out' ? 'bubble-out' : 'bubble-in'}">
            ${esc(m.body)}
            <span class="bubble-time">${m.direction === 'out' ? 'Toko/Bot' : 'Pembeli'} | ${fmtDateTime(m.created_at)}</span>
          </div>`
          )
          .join('');
        box.scrollTop = box.scrollHeight;
      }

      if (state.selectedThreadJid) {
        await loadThread(state.selectedThreadJid);
      }

      document.querySelectorAll('.thread-item').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.selectedThreadJid = btn.dataset.jid;
          document.querySelectorAll('.thread-item').forEach((el) => el.classList.remove('active'));
          btn.classList.add('active');
          document.getElementById('chat-active-title').textContent = state.selectedThreadJid;
          document.getElementById('manual-reply-input').disabled = false;
          document.querySelector('#manual-reply-form button').disabled = false;
          loadThread(state.selectedThreadJid);
        });
      });

      document.getElementById('sim-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('sim-input');
        const msg = input.value.trim();
        if (!msg) return;
        input.value = '';
        try {
          await api('/api/tenant/simulator', { method: 'POST', body: { message: msg } });
          state.selectedThreadJid = 'simulator@s.whatsapp.net';
          await renderTenantMessages();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('manual-reply-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('manual-reply-input');
        const text = input.value.trim();
        if (!text || !state.selectedThreadJid) return;
        try {
          await api('/api/tenant/messages/send', {
            method: 'POST',
            body: { customer_jid: state.selectedThreadJid, text },
          });
          input.value = '';
          showToast('Balasan manual terkirim.');
          await loadThread(state.selectedThreadJid);
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  async function renderTenantSettings() {
    try {
      const res = await api('/api/tenant/settings');
      const t = res.tenant;
      state.tenant = t;

      document.getElementById('main-content').innerHTML = `
        <form id="settings-form">
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Identitas Toko & Status Bot</h3>
                <p class="panel-sub">Informasi dasar toko yang dibaca chatbot saat melayani pembeli.</p>
              </div>
              <label style="display:inline-flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;">
                <input type="checkbox" name="auto_reply_enabled" ${t.auto_reply_enabled === undefined || Number(t.auto_reply_enabled) === 1 ? 'checked' : ''}>
                Bot Balas Otomatis Aktif
              </label>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Nama Toko</label><input class="input" name="name" value="${esc(t.name)}" required></div>
              <div class="field"><label>No. Kontak Admin (Notif Order WA)</label><input class="input" name="store_phone" value="${esc(t.store_phone || '')}" placeholder="0812xxxxxxxx"></div>
            </div>
            <div class="field"><label>Deskripsi Singkat Toko</label><textarea class="textarea" name="store_description" placeholder="Contoh: Produsen oleh-oleh khas Sumbawa siap kirim seluruh Indonesia.">${esc(t.store_description || '')}</textarea></div>
            <div class="form-grid-2">
              <div class="field"><label>Alamat Toko</label><input class="input" name="store_address" value="${esc(t.store_address || '')}" placeholder="Kota, kecamatan, alamat toko"></div>
              <div class="field"><label>Link Sosmed / Google Maps</label><input class="input" name="social_link" value="${esc(t.social_link || '')}" placeholder="https://instagram.com/tokokamu"></div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Jam Operasional Toko</h3>
                <p class="panel-sub">Bot akan memberitahu status buka/tutup otomatis sesuai zona waktu toko.</p>
              </div>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Jam Buka</label><input class="input" type="time" name="open_time" value="${esc(t.open_time || '')}"></div>
              <div class="field"><label>Jam Tutup</label><input class="input" type="time" name="close_time" value="${esc(t.close_time || '')}"></div>
            </div>
            <div class="form-grid-2">
              <div class="field"><label>Hari Operasional</label><input class="input" name="open_days" value="${esc(t.open_days || '')}" placeholder="Contoh: Senin - Sabtu"></div>
              <div class="field">
                <label>Zona Waktu</label>
                <select class="select" name="timezone">
                  <option value="Asia/Jakarta" ${t.timezone === 'Asia/Jakarta' ? 'selected' : ''}>WIB (Asia/Jakarta)</option>
                  <option value="Asia/Makassar" ${!t.timezone || t.timezone === 'Asia/Makassar' ? 'selected' : ''}>WITA (Asia/Makassar)</option>
                  <option value="Asia/Jayapura" ${t.timezone === 'Asia/Jayapura' ? 'selected' : ''}>WIT (Asia/Jayapura)</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label>Pesan Saat Toko Tutup</label>
              <textarea class="textarea" name="closed_message" placeholder="Contoh: Maaf Kak, toko sedang tutup. Pesanan tetap kami catat dan diproses saat buka besok pagi.">${esc(t.closed_message || '')}</textarea>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Pengiriman & Minimal Order</h3>
                <p class="panel-sub">Dipakai AI untuk menjawab pertanyaan ongkir dan memvalidasi checkout.</p>
              </div>
            </div>
            <div class="field"><label>Info Pengiriman & Ongkir</label><textarea class="textarea" name="shipping_info" placeholder="Contoh: Kirim via JNE/J&T/Maxim. Gratis ongkir dalam kota minimal belanja Rp100.000.">${esc(t.shipping_info || '')}</textarea></div>
            <div class="field" style="max-width:260px;"><label>Minimal Belanja (Rp, 0 = tanpa minimal)</label><input class="input" type="number" min="0" name="min_order_amount" value="${Number(t.min_order_amount || 0)}"></div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Pembayaran, Rekening & QRIS</h3>
              </div>
            </div>
            <div class="field">
              <label>Info Rekening / Pembayaran</label>
              <textarea class="textarea" name="payment_info" placeholder="Contoh: BCA 1234567890 a.n. Nama Toko&#10;DANA / GoPay: 0812xxxx">${esc(t.payment_info || '')}</textarea>
            </div>
            <div class="field">
              <label>Gambar QRIS (Opsional, otomatis dikirim saat pembeli memilih QRIS)</label>
              <input class="input" type="file" accept="image/png,image/jpeg,image/webp" id="qris-file-input">
              ${t.qris_file ? `<div style="margin-top:8px;display:flex;align-items:center;gap:12px;"><img src="${uploadUrl(t.qris_file)}" alt="QRIS Toko" style="width:96px;height:96px;object-fit:contain;border:1px solid var(--border);border-radius:6px;background:#fff;"><button type="button" class="btn btn-danger btn-sm" id="remove-qris-btn">Hapus QRIS</button></div>` : ''}
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>Pesan Sambutan & Gaya Bahasa AI</h3>
              </div>
            </div>
            <div class="field">
              <label>Pesan Sambutan (Mode Menu)</label>
              <textarea class="textarea" name="welcome_message" placeholder="Halo! Selamat datang di toko kami.">${esc(t.welcome_message || '')}</textarea>
            </div>
            <div class="field">
              <label>Persona / Gaya Bahasa AI</label>
              <textarea class="textarea" name="ai_persona" placeholder="Contoh: Ramah, panggil Kak, jawab singkat dan selalu arahkan ke checkout.">${esc(t.ai_persona || '')}</textarea>
            </div>
            <button type="submit" class="btn btn-primary">Simpan Semua Pengaturan</button>
          </div>
        </form>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>Ganti Kata Sandi Akun</h3>
              <p class="panel-sub">Perbarui kata sandi login Anda secara mandiri.</p>
            </div>
          </div>
          <form id="change-pw-form">
            <div class="form-grid-2">
              <div class="field"><label>Kata Sandi Lama</label><input class="input" type="password" name="old_password" required></div>
              <div class="field"><label>Kata Sandi Baru (min. 6 karakter)</label><input class="input" type="password" name="new_password" minlength="6" required></div>
            </div>
            <button type="submit" class="btn btn-outline">Ubah Kata Sandi</button>
          </form>
        </div>
      `;

      document.getElementById('change-pw-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        try {
          await api('/api/auth/change-password', { method: 'POST', body: Object.fromEntries(fd.entries()) });
          e.target.reset();
          showToast('Kata sandi berhasil diperbarui.');
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('remove-qris-btn')?.addEventListener('click', async () => {
        try {
          await api('/api/tenant/settings', { method: 'PUT', body: { remove_qris: true } });
          showToast('Gambar QRIS dihapus.');
          renderTenantSettings();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const body = Object.fromEntries(fd.entries());
        body.auto_reply_enabled = fd.get('auto_reply_enabled') === 'on';
        body.min_order_amount = Number(fd.get('min_order_amount') || 0);
        const file = document.getElementById('qris-file-input').files[0];
        try {
          if (file) {
            body.qris_data_url = await readFileAsDataUrl(file);
          }
          await api('/api/tenant/settings', { method: 'PUT', body });
          showToast('Pengaturan toko disimpan.');
          renderTenantSettings();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      showError(err.message);
    }
  }

  // ================= AUTH FLOW =================
  function showAuth() {
    stopQrPolling();
    stopOrderPolling();
    state.orderAlertCount = 0;
    state.lastKnownOrderCount = null;
    document.getElementById('app-view').classList.add('hidden');
    document.getElementById('auth-view').classList.remove('hidden');
  }

  function showApp(user, tenant) {
    state.user = user;
    state.tenant = tenant || null;
    document.getElementById('auth-view').classList.add('hidden');
    document.getElementById('app-view').classList.remove('hidden');
    document.getElementById('sidebar-role-label').textContent =
      user.role === 'super_admin' ? 'Super Admin' : (tenant?.name || 'Dashboard UMKM');
    document.getElementById('sidebar-user-name').textContent = user.name;
    document.getElementById('sidebar-user-email').textContent = user.email;
    const defaultPage = user.role === 'super_admin' ? 'admin-overview' : 'tenant-overview';
    navigate(defaultPage);
    if (user.role === 'tenant') {
      startOrderPolling();
    }
  }

  function bindAuthEvents() {
    const tabLogin = document.getElementById('tab-login');
    const tabReg = document.getElementById('tab-register');
    const loginForm = document.getElementById('login-form');
    const regForm = document.getElementById('register-form');
    const alertBox = document.getElementById('auth-alert');

    function setTab(mode) {
      alertBox.classList.add('hidden');
      const isLogin = mode === 'login';
      tabLogin.classList.toggle('active', isLogin);
      tabLogin.setAttribute('aria-selected', String(isLogin));
      tabReg.classList.toggle('active', !isLogin);
      tabReg.setAttribute('aria-selected', String(!isLogin));
      loginForm.classList.toggle('hidden', !isLogin);
      regForm.classList.toggle('hidden', isLogin);
    }

    tabLogin.addEventListener('click', () => setTab('login'));
    tabReg.addEventListener('click', () => setTab('register'));

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      alertBox.classList.add('hidden');
      const btn = document.getElementById('login-submit');
      btn.disabled = true;
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: {
            email: document.getElementById('login-email').value.trim(),
            password: document.getElementById('login-password').value,
          },
        });
        showApp(res.user, res.tenant);
      } catch (err) {
        alertBox.textContent = err.message;
        alertBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    regForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      alertBox.classList.add('hidden');
      const btn = document.getElementById('reg-submit');
      btn.disabled = true;
      try {
        const res = await api('/api/auth/register', {
          method: 'POST',
          body: {
            store_name: document.getElementById('reg-store').value.trim(),
            name: document.getElementById('reg-owner').value.trim(),
            phone: document.getElementById('reg-phone').value.trim(),
            email: document.getElementById('reg-email').value.trim(),
            password: document.getElementById('reg-password').value,
          },
        });
        showApp(res.user, res.tenant);
      } catch (err) {
        alertBox.textContent = err.message;
        alertBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  async function init() {
    applyTheme(localStorage.getItem('biject_theme') || 'light');

    document.getElementById('theme-toggle-auth').addEventListener('click', toggleTheme);
    document.getElementById('theme-toggle-app').addEventListener('click', toggleTheme);
    document.getElementById('modal-close').addEventListener('click', closeModal);
    document.getElementById('modal-root').addEventListener('click', (e) => {
      if (e.target.id === 'modal-root') closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });
    document.getElementById('sidebar-open').addEventListener('click', () => {
      document.getElementById('sidebar').classList.add('open');
    });
    document.getElementById('sidebar-close').addEventListener('click', () => {
      document.getElementById('sidebar').classList.remove('open');
    });
    document.getElementById('logout-btn').addEventListener('click', async () => {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
      state.user = null;
      state.tenant = null;
      showAuth();
    });

    bindAuthEvents();

    try {
      const cfg = await api('/api/config');
      state.basePath = cfg.basePath || '';
      if (cfg.site) applySiteBranding(cfg.site);
      const gWrap = document.getElementById('google-auth-wrap');
      const gBtn = document.getElementById('google-auth-btn');
      if (gWrap && gBtn && cfg.googleAuthEnabled) {
        gBtn.href = apiUrl('/api/auth/google');
        gWrap.classList.remove('hidden');
      }
    } catch {
      state.basePath = '';
    }

    const qErr = new URLSearchParams(window.location.search).get('error');
    if (qErr) {
      const alertBox = document.getElementById('auth-alert');
      const errMap = {
        google_disabled: 'Login Google belum diaktifkan oleh administrator.',
        google_invalid_state: 'Sesi verifikasi Google tidak valid. Silakan coba lagi.',
        google_token_failed: 'Gagal memverifikasi kode login Google.',
        google_profile_failed: 'Gagal mengambil profil akun Google.',
        google_email_unverified: 'Email Google Anda belum terverifikasi.',
        account_disabled: 'Akun Anda sedang dinonaktifkan.',
        register_closed: 'Pendaftaran akun baru sedang ditutup.',
      };
      if (alertBox) {
        alertBox.textContent = errMap[qErr] || 'Terjadi kendala saat login dengan Google.';
        alertBox.classList.remove('hidden');
      }
    }

    try {
      const me = await api('/api/auth/me');
      showApp(me.user, me.tenant);
    } catch {
      showAuth();
      if (window.location.pathname.endsWith('/register')) {
        document.getElementById('tab-register')?.click();
      }
    }
    const authBrand = document.querySelector('#auth-view .brand-mark');
    if (authBrand) {
      authBrand.style.cursor = 'pointer';
      authBrand.title = 'Kembali ke Beranda';
      authBrand.addEventListener('click', () => {
        window.location.href = (state.basePath || '') + '/';
      });
    }
  }

  init();
})();

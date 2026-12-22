(function () {
  'use strict';

  const DEMO_INITIAL =
    'Halo! Selamat datang di toko kami. Pilih skenario di bawah untuk melihat bagaimana bot melayani pembeli secara otomatis.';

  const DEMO_FLOWS = {
    catalog: {
      user: 'kak ada produk apa aja?',
      bot: '*Katalog Toko Contoh*\n1. *Keripik Pisang* : ~Rp15.000~ *Rp12.000*/bungkus (Stok: 25)\n   Varian: Original, Pedas, Coklat\n2. *Madu Hutan* : Rp45.000/botol (Stok: 12)\n\nKetik contoh: *pesan 2 keripik pisang*',
    },
    order: {
      user: 'pesan 2 keripik pisang coklat',
      bot: '*Keranjang Belanja Anda:*\n1. Keripik Pisang x2 bungkus = Rp24.000\n*Subtotal: Rp24.000*\n\nKetik *checkout* untuk mengisi alamat dan metode bayar.',
    },
    checkout: {
      user: 'Nama: Budi Santoso\nAlamat: Jl. Merdeka 10, Sumbawa\nBayar: QRIS',
      bot: '*Pesanan Berhasil Dibuat!*\nKode Order: *ORD-20261223-001*\nTotal: *Rp24.000* (QRIS)\n\nSilakan kirim foto bukti pembayaran agar admin memverifikasi. (Notifikasi otomatis terkirim ke WA admin toko.)',
    },
    status: {
      user: 'cek order ORD-20261223-001',
      bot: '*Status Pesanan Anda:*\n- *ORD-20261223-001* | Rp24.000 | *Dikirim*\nKurir: J&T | Resi: JP99887766',
    },
  };

  const MERCHANT_PREVIEW_CARDS = [
    {
      title: 'Katalog, Varian & Diskon',
      desc: 'Atur produk, foto, stok, satuan, varian rasa/ukuran, dan harga promo yang langsung dihitung otomatis oleh bot.',
      icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
    },
    {
      title: 'Verifikasi Bukti & Resi',
      desc: 'Tombol cepat Lunas, Tolak Bukti dengan alasan, dan Kirim / Resi yang otomatis mengirim kabar ke WhatsApp pembeli.',
      icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>',
    },
    {
      title: 'Laporan & Broadcast Business',
      desc: 'Grafik omzet harian, metode bayar, produk terlaris, Export CSV, serta database pelanggan otomatis dan broadcast promo.',
      icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    },
  ];

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rp(n) {
    return 'Rp' + Number(n || 0).toLocaleString('id-ID');
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('biject_theme', theme);
    const btn = document.getElementById('theme-toggle');
    if (btn) btn.textContent = theme === 'dark' ? 'Terang' : 'Gelap';
  }

  function initDemoChat() {
    const box = document.getElementById('demo-messages');
    const prompts = document.getElementById('demo-prompts');
    const resetBtn = document.getElementById('demo-reset');
    if (!box || !prompts) return;

    resetBtn?.addEventListener('click', () => {
      box.innerHTML = `<div class="msg msg-out">${esc(DEMO_INITIAL)}</div>`;
    });

    prompts.querySelectorAll('[data-demo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const flow = DEMO_FLOWS[btn.dataset.demo];
        if (!flow) return;

        const userMsg = document.createElement('div');
        userMsg.className = 'msg msg-in';
        userMsg.textContent = flow.user;
        box.appendChild(userMsg);
        box.scrollTop = box.scrollHeight;

        const typing = document.createElement('div');
        typing.className = 'msg msg-out';
        typing.textContent = 'Mengetik...';
        box.appendChild(typing);
        box.scrollTop = box.scrollHeight;

        setTimeout(() => {
          typing.textContent = flow.bot;
          box.scrollTop = box.scrollHeight;
        }, 380);
      });
    });
  }

  function initRolePreview() {
    const body = document.getElementById('preview-body');
    if (!body) return;
    body.innerHTML = MERCHANT_PREVIEW_CARDS
      .map(
        (c) => `
        <div class="pv-card">
          <div class="pv-icon" aria-hidden="true">${c.icon}</div>
          <h3>${esc(c.title)}</h3>
          <p>${esc(c.desc)}</p>
        </div>`
      )
      .join('');
  }

  function initFaq() {
    document.querySelectorAll('.faq-item').forEach((item) => {
      const btn = item.querySelector('.faq-q');
      btn?.addEventListener('click', () => {
        const isOpen = item.classList.toggle('open');
        btn.setAttribute('aria-expanded', String(isOpen));
        const icon = btn.querySelector('span:last-child');
        if (icon) icon.textContent = isOpen ? '-' : '+';
      });
    });
  }

  function initReveal() {
    const els = document.querySelectorAll('.reveal');
    if (!('IntersectionObserver' in window)) {
      els.forEach((el) => el.classList.add('in-view'));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in-view');
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.12 }
    );
    els.forEach((el) => io.observe(el));
  }

  async function loadPublicConfigAndPlans() {
    let basePath = '';
    let site = null;
    try {
      const cfg = await (await fetch('api/config')).json();
      basePath = cfg.basePath || '';
      site = cfg.site || null;
    } catch {
      basePath = '';
    }

    const withBase = (p) => `${basePath}${p}`;
    ['nav-login-link', 'foot-login', 'cta-band-login'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.href = withBase('/login');
    });
    ['nav-register-link', 'hero-cta-reg', 'foot-reg', 'cta-band-reg'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.href = withBase('/register');
    });
    const sm = document.getElementById('foot-sitemap');
    if (sm) sm.href = withBase('/sitemap.xml');

    if (site) {
      const name = site.site_name || 'Biject WA';
      const bn = document.getElementById('brand-name');
      if (bn) bn.textContent = name;
      const box = document.getElementById('brand-box');
      if (box) {
        if (site.site_logo) {
          box.style.background = 'transparent';
          box.innerHTML = `<img src="${withBase('/uploads/' + site.site_logo)}" alt="${esc(name)}">`;
        } else {
          box.textContent = name.split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || 'BW';
        }
      }
      const h1 = document.getElementById('hero-headline');
      if (h1 && site.site_tagline) h1.textContent = site.site_tagline;
      const ft = document.getElementById('footer-text');
      if (ft && site.footer_text) ft.textContent = site.footer_text;

      const waPhone = String(site.contact_phone || '').replace(/[^\d]/g, '');
      if (waPhone.length >= 8) {
        const intl = waPhone.startsWith('0') ? '62' + waPhone.slice(1) : waPhone;
        const fw = document.getElementById('foot-wa');
        if (fw) {
          fw.href = `https://wa.me/${intl}?text=${encodeURIComponent('Halo Admin, saya ingin bertanya tentang ' + name)}`;
          fw.style.display = 'inline';
        }
      }
    }

    const grid = document.getElementById('plans-grid');
    if (!grid) return;
    try {
      const data = await (await fetch('api/public/plans')).json();
      const plans = data.plans || [];
      if (!plans.length) {
        grid.innerHTML = '<div class="plan-card"><p class="plan-desc">Daftar paket belum tersedia.</p></div>';
        return;
      }
      grid.innerHTML = plans
        .map((p) => {
          const isBusiness = p.slug === 'business';
          const isHighlight = isBusiness || p.slug === 'pro';
          const items = [
            `Maks. ${p.max_products} produk katalog`,
            `${p.max_ai_replies} balasan AI / bulan`,
          ];
          if (Number(p.allow_checkout)) items.push('Checkout otomatis 1 pesan');
          if (Number(p.allow_reports)) items.push('Laporan penjualan & Export CSV');
          if (Number(p.allow_variants_discount)) items.push('Varian produk & harga diskon');
          if (Number(p.allow_local_shipping)) items.push('Dukungan mitra jasa kirim daerah');
          if (Number(p.allow_custom_persona)) items.push('Kustom persona AI toko');
          if (Number(p.allow_broadcast)) items.push('Database pelanggan & Broadcast');
          return `
            <article class="plan-card ${isHighlight ? 'highlight' : ''}">
              <div class="plan-head-row">
                <h3 class="plan-name">${esc(p.name)}</h3>
                ${isBusiness ? '<span class="plan-tag">Lengkap</span>' : (p.slug === 'trial' ? '<span class="plan-tag">Coba</span>' : '')}
              </div>
              <div class="plan-price">${Number(p.price) > 0 ? rp(p.price) : 'Gratis'} <span>/ ${p.duration_days} hr</span></div>
              ${p.description ? `<p class="plan-desc">${esc(p.description)}</p>` : ''}
              <ul class="plan-list">${items.map((x) => `<li><span class="plan-check">+</span><span>${esc(x)}</span></li>`).join('')}</ul>
              <a href="${withBase('/register')}" class="btn ${isHighlight ? 'btn-primary' : 'btn-outline'}">Pilih ${esc(p.name)}</a>
            </article>`;
        })
        .join('');
    } catch {
      grid.innerHTML = '<div class="plan-card"><p class="plan-desc">Gagal memuat daftar paket. Silakan muat ulang halaman.</p></div>';
    }
  }

  applyTheme(localStorage.getItem('biject_theme') || 'light');
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const curr = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(curr === 'dark' ? 'light' : 'dark');
  });

  initDemoChat();
  initRolePreview();
  initFaq();
  initReveal();
  loadPublicConfigAndPlans();
})();

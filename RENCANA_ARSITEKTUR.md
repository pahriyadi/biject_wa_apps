# Rencana Arsitektur — Biject WA (SaaS Chatbot WhatsApp UMKM)

Platform SaaS **multi-tenant** berbasis **Node.js + Express + Baileys v7 + MySQL** yang dirancang ringan agar bisa berjalan di **localhost (XAMPP)**, **cPanel (Setup Node.js App)** untuk tahap awal (1–5 UMKM), dan mudah dipindahkan ke **VPS** saat berkembang.

---

## 1. Peran Pengguna (Roles)
- **Super Admin (Pemilik Platform):**
  - Kelola daftar akun UMKM (tenant), aktifkan/perpanjang masa aktif langganan.
  - Atur paket & batasan fitur (*Basic*, *Pro*, *Business*): kuota produk, kuota balasan AI/bulan, akses fitur checkout & broadcast.
- **UMKM (Tenant / Merchant):**
  - Login dashboard masing-masing.
  - Scan QR WhatsApp nomor tokonya sendiri (`auth_sessions/tenant_<id>/`).
  - Kelola profil toko, rekening/QRIS pembayaran, katalog produk (nama, harga, stok, deskripsi, foto).
  - Pantau pesan masuk, status pesanan (**Pending -> Menunggu Pembayaran -> Lunas -> Dikirim -> Selesai**).

---

## 2. Alur Chatbot UMKM (AI + Katalog + Checkout)
1. Calon pembeli mengirim pesan ke WhatsApp toko (misal: *"kak ada keripik pisang 2 bungkus kirim ke Sumbawa, bayarnya gimana?"*).
2. Bot memeriksa paket langganan & kuota toko tersebut.
3. **Mode AI (Gemini API):** Sistem mengirim konteks katalog & info toko (tanpa *full history* agar hemat RAM) ke AI untuk memahami maksud pembeli (*tanya produk*, *pesan barang*, *tanya ongkir*, *checkout*, *komplain*).
4. **Mode Cadangan (Non-AI / Kuota Habis):** Menu angka interaktif (Daftar Produk, Cek Harga, Cara Order, Hubungi Admin).
5. **Proses Checkout Otomatis:**
   - Kumpulkan: Produk + Jumlah -> Nama Penerima -> Alamat -> Metode Pembayaran (Transfer / QRIS / COD).
   - Hitung total harga otomatis.
   - Buat **Kode Order** (contoh: `ORD-20261221-001`) dan simpan ke tabel `orders`.
   - Terima bukti transfer dari pembeli dan ubah status menjadi *Menunggu Verifikasi* di dashboard UMKM.

---

## 3. Rancangan Tabel Database (MySQL)
- `users` — akun Super Admin & UMKM (role, email, password hash, tenant_id)
- `plans` — definisi paket langganan (nama, harga, durasi hari, max_products, max_ai_replies, allow_ai, allow_checkout, allow_broadcast)
- `tenants` — data toko UMKM (nama toko, slug, wa_status, wa_number, plan_id, expired_at, payment_info, qris_file, ai_persona)
- `products` — katalog produk per tenant (tenant_id, name, price, stock, unit, description, image_url, is_active)
- `conversations` — status/keranjang sementara pembeli per `(tenant_id, customer_jid)` untuk alur checkout
- `orders` — transaksi checkout (order_code, tenant_id, customer_name, customer_phone, address, items_json, total_amount, status, proof_file)
- `usage_logs` — hitung pemakaian balasan AI / bulan per tenant

---

## 4. Optimasi Hemat RAM untuk cPanel (`Setup Node.js App`)
- `syncFullHistory: false` pada setiap socket Baileys tenant.
- 1 proses Node.js mengelola banyak sesi tenant via `Map<tenantId, sock>`.
- Sesi tenant yang masa aktifnya **habis / suspended** otomatis dimatikan agar tidak memakan RAM.
- Batas konfigurasi `MAX_ACTIVE_TENANTS` di `.env`.

---

## 5. Urutan Pengerjaan di Chat Baru
1. Setup `src/db.js` (koneksi MySQL + migrasi tabel otomatis + seed Super Admin & paket default).
2. Setup `src/tenantManager.js` (multi-tenant Baileys manager + QR per tenant + hemat RAM).
3. Setup `src/aiEngine.js` (integrasi Gemini API + parser intent & keranjang checkout).
4. Setup `index.js` (Express server, auth Super Admin & UMKM, REST API CRUD produk/order/langganan).
5. Bangun Dashboard Web (`public/`): Halaman Login/Daftar, Panel Super Admin, Panel UMKM (QR WA, Katalog Produk, Order Masuk, Pengaturan Toko & AI).

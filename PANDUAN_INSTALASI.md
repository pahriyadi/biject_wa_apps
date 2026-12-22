# Panduan Instalasi Biject WA (Lokal XAMPP & cPanel)

Panduan ini disusun berurutan agar mudah diikuti saat menjalankan **Biject WA** di komputer lokal maupun saat deploy ke domain & hosting **cPanel**.

---

## Bagian A — Menjalankan di Lokal (XAMPP)

### 1. Prasyarat
- **Node.js** versi 18 / 20 / 22 / 24
- **XAMPP** (hanya **MySQL** yang wajib aktif)

### 2. Nyalakan Database
1. Buka **XAMPP Control Panel**.
2. Klik **Start** pada **MySQL** (port `3306`).

### 3. Siapkan File `.env`
1. Salin `.env.example` menjadi `.env`.
2. Sesuaikan nilainya:
   ```env
   PORT=3000
   BASE_PATH=
   SESSION_SECRET=isi_string_acak_minimal_32_karakter

   SUPER_ADMIN_EMAIL=admin@bijectwa.com
   SUPER_ADMIN_PASSWORD=ganti_password_kuat

   DB_HOST=localhost
   DB_PORT=3306
   DB_NAME=biject_wa
   DB_USER=root
   DB_PASS=

   GEMINI_API_KEY=isi_api_key_gemini_atau_kosongkan
   GEMINI_MODEL=gemini-3.5-flash-lite

   MAX_ACTIVE_TENANTS=5
   ```
   *(Catatan: `GEMINI_API_KEY` dan `GEMINI_MODEL` juga bisa diatur/diganti langsung dari dashboard **Super Admin -> Pengaturan AI** tanpa restart.)*

### 4. Install Dependensi & Jalankan
Buka PowerShell/Terminal di folder project (`c:\xampp\htdocs\biject_wa`):
```powershell
npm install
npm start
```
Saat pertama kali berjalan, sistem otomatis:
- Membuat database `biject_wa` (jika user MySQL memiliki izin).
- Membuat seluruh tabel (`plans`, `tenants`, `users`, `products`, `conversations`, `orders`, `usage_logs`, `messages`, `invoices`, `broadcasts`, `customers`, `platform_settings`, `shipping_partners`).
- Mengisi 4 paket default (`Trial`, `Basic`, `Pro`, `Business`) dan akun **Super Admin**.

### 5. Alamat Akses Lokal
- **Landing Page:** `http://localhost:3000/`
- **Login Dashboard:** `http://localhost:3000/login`
- **Daftar UMKM Baru:** `http://localhost:3000/register`
- **Robots / Sitemap SEO:** `http://localhost:3000/robots.txt` dan `http://localhost:3000/sitemap.xml`

---

## Bagian B — Instalasi Online di cPanel (Saat Domain Sudah Aktif)

### 1. Buat Database MySQL di cPanel
1. Login **cPanel** -> **MySQL Databases**.
2. Buat database baru (contoh: `usercpanel_bijectwa`).
3. Buat user database baru beserta password kuat.
4. Hubungkan user ke database -> pilih **ALL PRIVILEGES**.
5. Catat `DB_NAME`, `DB_USER`, dan `DB_PASS`.

### 2. Upload File Project
1. Di komputer lokal, arsipkan (`.zip`) seluruh isi folder `biject_wa` **KECUALI**:
   - `node_modules/` *(nanti diinstall langsung di cPanel)*
   - `auth_sessions/` *(jangan ikutkan sesi lokal)*
   - `.env` *(nanti dibuat ulang sesuai data cPanel)*
   - `*.log`
2. Di **cPanel -> File Manager**, buat folder aplikasi (misal `/home/usercpanel/biject_wa` — **di luar** `public_html` lebih aman).
3. Upload dan **Extract** file `.zip` tersebut.

### 3. Buat File `.env` di Server
Di dalam folder aplikasi cPanel, buat file `.env`:
```env
NODE_ENV=production
COOKIE_SECURE=1

PORT=3000
BASE_PATH=
SESSION_SECRET=buat_string_acak_baru_minimal_32_karakter

SUPER_ADMIN_EMAIL=email_admin_anda@domainanda.com
SUPER_ADMIN_PASSWORD=PasswordKuatUnik123!

DB_HOST=localhost
DB_PORT=3306
DB_NAME=usercpanel_bijectwa
DB_USER=usercpanel_dbuser
DB_PASS=password_database_cpanel

GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.5-flash-lite

MAX_ACTIVE_TENANTS=5
```
> **Penting:** Jika Anda memasang di subfolder domain (misal `https://domainanda.com/wa`), isi `BASE_PATH=/wa`. Jika di root domain (`https://domainanda.com`), biarkan `BASE_PATH=` kosong.

### 4. Konfigurasi `Setup Node.js App` di cPanel
1. Buka **cPanel -> Setup Node.js App**.
2. Klik **Create Application**:
   - **Node.js version:** pilih **20.x** atau **22.x** (terbaru yang stabil)
   - **Application mode:** `Production`
   - **Application root:** `biject_wa`
   - **Application URL:** pilih domain Anda
   - **Application startup file:** `index.js`
3. Klik **Create**.
4. Klik tombol **Run NPM Install** di halaman aplikasi Node.js tersebut.
5. Klik **Restart** aplikasi.
6. Pastikan SSL (**HTTPS / AutoSSL**) sudah aktif untuk domain Anda.

---

## Bagian C — Konfigurasi Awal di Dashboard Super Admin

Setelah membuka `https://domainanda.com/login` dan masuk sebagai **Super Admin**, lakukan berurutan:

1. **Sistem & Keamanan**
   - **Ganti password Super Admin** (jangan pernah biarkan password default `admin12345` saat online!).
   - Atur **Batas Sesi WA Aktif Bersamaan**, **Durasi Trial** (default `5` hari), **Paket Awal Pendaftar Baru** (default `Trial`), dan toggle **Pendaftaran Mandiri UMKM**.
   - Pastikan indikator di **Audit Keamanan Real-Time** semuanya berstatus `AMAN`.

2. **Pengaturan Website**
   - Isi **Nama Website**, **Tagline**, **Link / URL Website** (`https://domainanda.com`), **Email & No. WA Support**, dan **Teks Footer**.
   - Upload **Logo**, **Favicon**, dan **Gambar Open Graph** (untuk preview rapi saat link dibagikan di WA).
   - Isi **Meta Title**, **Meta Description**, dan **Meta Keywords** untuk SEO Google.

3. **Pengaturan AI**
   - Masukkan **Gemini API Key** dari Google AI Studio (`https://aistudio.google.com/apikey`).
   - Model rekomendasi hemat kuota: `gemini-3.5-flash-lite`.
   - Klik **Test Koneksi AI** untuk memastikan status `KONEKSI_OK`.

4. **Paket Langganan**
   - Tinjau harga, durasi, kuota produk, kuota balasan AI/bulan, dan 8 toggle fitur pada tiap paket (`Trial`, `Basic`, `Pro`, `Business`).
   - Pastikan `Broadcast Promo` hanya aktif di paket yang Anda inginkan (default: hanya `Business`).

5. **WhatsApp Pemilik**
   - Klik **Mulai & Tampilkan QR**, lalu scan dari HP pemilik platform.
   - Uji kirim pesan lewat form **Test Kirim Pesan**.

6. **Mitra Jasa Kirim (Opsional)**
   - Aktifkan toggle **ON** hanya jika sudah bekerja sama dengan kurir lokal di daerah Anda.

---

## Bagian D — Mengaktifkan Login Akun Google (OAuth 2.0)

1. Buka [Google Cloud Console](https://console.cloud.google.com/) -> **APIs & Services -> Credentials**.
2. Konfigurasi **OAuth consent screen** terlebih dahulu (External, isi nama aplikasi & email).
3. Klik **Create Credentials -> OAuth client ID -> Web application**.
4. Di menu **Super Admin -> Sistem & Keamanan -> Login Akun Google**, salin **Authorized Redirect URI** (contoh: `https://domainanda.com/api/auth/google/callback`) lalu tempel ke Google Cloud Console.
5. Salin **Client ID** dan **Client Secret** dari Google ke form **Login Akun Google** di dashboard Biject WA.
6. Nyalakan toggle **ON** -> klik **Simpan Login Google**.
7. Tombol **Lanjutkan dengan Google** akan otomatis muncul di `/login` dan `/register`.

---

## Bagian E — Troubleshooting Cepat

| Kendala | Penyebab Umum & Solusi |
|---|---|
| `Gagal terhubung ke MySQL` | Pastikan MySQL aktif, lalu cek `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASS` di `.env`. |
| QR WhatsApp tidak muncul | Pastikan `auth_sessions/` bisa ditulis (permission write), lalu cek batas `MAX_ACTIVE_TENANTS` di *Sistem & Keamanan*. |
| Error `401` atau `404` pada Gemini | Pastikan API Key valid, model diset `gemini-3.5-flash-lite`, dan uji lewat tombol **Test Koneksi AI**. |
| Login Google `redirect_uri_mismatch` | Pastikan **Link / URL Website** di *Pengaturan Website* sama persis dengan domain (`https://...`), dan salin ulang Redirect URI ke Google Cloud Console. |
| RAM server cPanel tinggi | Turunkan `MAX_ACTIVE_TENANTS` (misal `3`–`5`) dan pastikan tenant yang kedaluwarsa tidak dibiarkan aktif. |

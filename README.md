# INTRA-OBS & PACU — Clinical Anesthesia Workspace

Aplikasi web (PWA, single-file) untuk pencatatan intraoperatif & PACU di
Instalasi Anestesi — vital sign, teknik anestesi, sign-in checklist, operan
perawat via barcode ID, skor PACU, hingga laporan cetak. Berjalan offline-first
di browser, dengan opsi sinkronisasi real-time ke Firebase.

## Isi Paket

| Path                       | Fungsi                                                    |
|----------------------------|-----------------------------------------------------------|
| `index.html`               | Markup UI (struktur halaman, modal, drawer)                |
| `css/tailwind.css`         | Tailwind v3.4.17 statis (dibangun lokal, tanpa CDN)        |
| `css/app.css`              | Gaya aplikasi & tema navy/teal                             |
| `tools/build-tailwind.py`  | Membangun ulang css/tailwind.css secara offline            |
| `tailwind.config.js`       | Konfigurasi Tailwind untuk CLI resmi (alternatif)          |
| `js/boot.js`               | Skrip awal (menyembunyikan layar login jika sesi tersimpan)|
| `js/handover.js`           | Smart SBAR & Handover Center (dimuat sebelum app.js)       |
| `js/home.js`               | Dashboard Home & kartu Handover Center (dimuat sebelum app.js)|
| `js/app.js`                | Logika aplikasi lainnya (belum dipecah per modul)          |
| `manifest.webmanifest`     | Metadata PWA                                               |
| `sw.js`                    | Service worker (cache `intra-obs-v10`)                      |
| `tests/check.js`           | Uji statis: `node tests/check.js`                          |

Seluruh file dan folder **harus dipertahankan strukturnya** saat di-deploy (mis. GitHub
Pages, hosting statis internal RS, atau dibuka langsung dari server lokal).

## Menjalankan Aplikasi

1. Unggah ketiga file ke hosting statis (GitHub Pages, Netlify, server intranet RS, dll.)
   atau jalankan lewat `localhost` (mis. `npx serve .`).
2. Buka `index.html` lewat **HTTPS** atau **localhost** — ini wajib, karena:
   - Service worker (`sw.js`) hanya aktif di konteks aman (https/localhost).
   - Fitur Kunci Aplikasi (PIN) memakai Web Crypto API yang juga butuh konteks aman.
3. Buka sekali saat online agar font, Tailwind, dan aset ter-cache — setelah itu
   aplikasi bisa dibuka tanpa internet.
4. (Opsional) Di Chrome/Edge/Safari, gunakan menu "Add to Home Screen" / "Install App"
   agar tampil seperti aplikasi native di tablet/HP ruang OK.

## Sinkronisasi Firebase (Opsional)

Menu **Firebase Sync & Kode Unit** (sidebar / drawer) memungkinkan beberapa device
di satu unit berbagi data kasus yang sama secara real-time.

- Isi **Database URL**, **Web API Key**, dan **Kode Unit/Kamar OK**.
- Di **Firebase Console**: aktifkan **Authentication → Anonymous**, lalu atur
  **Realtime Database Rules** minimal `".read": "auth != null", ".write": "auth != null"`.
  **Jangan** biarkan Rules terbuka (`true`/`true`) karena data pasien akan bisa
  diakses siapa pun yang tahu Database URL.
- Tanpa konfigurasi ini, aplikasi tetap berjalan penuh dalam **Mode Lokal**
  (data hanya tersimpan di browser/device tersebut).

## Kunci Aplikasi (PIN)

Fitur ini mencegah orang lain melihat data pasien saat device ditinggal di ruang
OK/PACU. **Ini bukan enkripsi penuh** — hanya penghalang tampilan (PIN disimpan
sebagai hash, bukan teks biasa) — keamanan fisik device tetap harus dijaga.

### Mengaktifkan / Mengganti PIN

1. Buka tab **4. Laporan & Master → Sinkronisasi & Pengaturan → Kunci Aplikasi (PIN) → Atur PIN**.
2. Masukkan PIN baru (4–6 digit) dan konfirmasinya, pilih durasi "Kunci Otomatis"
   (mis. 5 menit tanpa aktivitas), lalu simpan.
3. Saat pertama kali diaktifkan, aplikasi akan menampilkan **Kode Pemulihan**
   (8 karakter) **satu kali saja** — catat dan simpan di tempat aman (mis. buku
   serah terima shift OK/PACU, bukan ditempel di device).

Setelah aktif, aplikasi akan:
- Meminta PIN setiap kali dibuka ulang / di-reload.
- Mengunci otomatis setelah tidak ada aktivitas sesuai durasi yang diatur, atau
  setelah ditinggal di background lebih lama dari durasi tersebut.
- Bisa dikunci manual kapan saja lewat tombol **"Kunci Aplikasi"** di sidebar/drawer.

### Jika Lupa PIN

Di layar kunci, klik **"Lupa PIN? Gunakan kode pemulihan"**, lalu masukkan kode
8 karakter yang dicatat saat setup. Setelah berhasil, aplikasi akan meminta Anda
langsung mengatur PIN baru.

### Jika Lupa PIN **DAN** Kode Pemulihan (Reset Darurat oleh Admin/IT)

Karena aplikasi ini sepenuhnya berjalan di browser (tanpa server/akun pusat),
tidak ada mekanisme "reset via email/WA". Jika PIN dan kode pemulihan sama-sama
hilang, lakukan reset darurat **di device & browser yang sama tempat PIN itu diatur**:

1. Buka halaman aplikasi (boleh dalam kondisi terkunci).
2. Buka **DevTools** browser: tekan `F12`, atau klik kanan → **Inspect**, lalu
   pilih tab **Console**.
3. Ketik perintah berikut lalu tekan **Enter**:
   ```js
   localStorage.removeItem('intra_obs_lock_cfg_v1');
   ```
4. Refresh halaman (`F5`). Kunci PIN otomatis nonaktif.
5. **Segera** atur PIN baru lewat menu Pengaturan agar device kembali terlindungi.

> ⚠️ **Data pasien TIDAK terhapus** oleh langkah ini — perintah di atas hanya
> menghapus konfigurasi PIN (`intra_obs_lock_cfg_v1`), bukan data kasus
> (`intra_obs_pacu_workspace_v3`) atau konfigurasi Firebase.
>
> Karena langkah ini bisa dilakukan siapa pun yang punya akses fisik ke device
> dan tahu caranya, sebarkan instruksi ini **hanya ke admin/IT/penanggung jawab
> unit** — bukan ditempel di dekat device. Ini konsisten dengan sifat fitur PIN
> itu sendiri: mencegah orang iseng melihat sekilas, bukan menahan orang yang
> sengaja membongkar device.

## Catatan Keamanan & Data Pasien

- Data kasus (nama, No. RM, vital sign, dll.) tersimpan di `localStorage`
  browser device tersebut — pastikan device dikunci/dipakai sesuai kebijakan
  keamanan informasi RS.
- Mode Lokal sepenuhnya offline; aktifkan sinkronisasi Firebase hanya jika RS
  sudah menetapkan kebijakan data cloud (lihat bagian Firebase di atas).
- Fitur PIN mengurangi risiko *walk-up viewing*, tetapi bukan pengganti
  kebijakan akses & retensi rekam medis elektronik RS.
- Gunakan menu **Reset Data ke Demo Awal** dengan hati-hati — tindakan ini
  menghapus seluruh data kasus di device tersebut.

## Pembaruan terbaru

- **Halaman awal kosong**: tanpa data demo. Setelah login, tidak ada pasien yang terbuka otomatis; pilih pasien tersimpan atau buat pasien baru. Data demo lama di perangkat dibersihkan otomatis.
- **Penyimpanan lokal lebih kuat**: localStorage + cadangan IndexedDB, permintaan storage persisten, dan pemulihan otomatis bila localStorage terhapus.
- **Jejak audit aktivitas** tersimpan lokal (append-only, tab Log & Audit), bisa diunduh CSV.
- **Timer anestesi** otomatis berjalan saat pelumpuh otot (rocuronium, vecuronium, atracurium, cisatracurium, suksinilkolin, dll.) dicatat pertama kali.
- **Obat** punya pilihan fase: Pre-op, Induksi, Intra-op, Post-op.
- **Antibiotik profilaksis**: kartu khusus (diberikan / sudah diberikan sebelum OK / tidak diberikan + alasan / tidak diindikasikan), dengan selisih waktu terhadap insisi.
- **Teknik anestesi** menyesuaikan jenis (GA: Cormack-Lehane & percobaan; regional: level tusukan, jarum, level blok).
- **Asuhan keperawatan** (menu 4 di Intra-op): SDKI → SLKI → SIKI, lengkap dengan evaluasi.


## Tailwind lokal
Tailwind tidak lagi dimuat dari `cdn.tailwindcss.com`. `css/tailwind.css` dibangun oleh `python3 tools/build-tailwind.py`
(memakai build Tailwind 3.4.17 di `tools/vendor/` dan Playwright/Chromium). Jalankan ulang setiap kali menambahkan class baru.
Alternatif resmi: `npx tailwindcss@3.4.17 -c tailwind.config.js -i input.css -o css/tailwind.css --minify`.
Yang masih memakai internet: html2pdf (cdnjs, dicache service worker setelah dibuka online) dan Google Fonts (ada font cadangan sistem).

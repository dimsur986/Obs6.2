# Changelog
## Tahap 1 — Fondasi (tanpa perubahan perilaku)
- index.html dipecah: css/app.css, js/tailwind-config.js, js/boot.js, js/app.js. Urutan eksekusi script dipertahankan.
- sw.js: cache v6, daftar CORE mencakup file baru.
- tests/check.js: uji statis. Smoke test headless (Chromium) versi asli vs pecahan: hasil identik.
## Belum dikerjakan di tahap ini
- Vendor Tailwind/html2pdf/font (butuh unduh saat online), ikon PWA, pemecahan js/app.js per modul.
## Tahap 2 — Integritas data
- ID perangkat stabil (`getDeviceId`); `metaUpdatedBy` dicatat dan ikut tersinkron.
- Deteksi konflik meta (pasien, teknik, sign-in, SBAR): bila dua perangkat mengubah sejak sinkron terakhir, nilai yang kalah disimpan di `case.conflicts` (tidak hilang) + audit. Tombol "Integritas Data & Pemulihan" untuk meninjau.
- `metaSyncedAt` ditandai hanya setelah PATCH ke Firebase sukses. Kasus lama dimigrasi dengan menganggapnya sudah sinkron.
- Purge setelah finalisasi: salinan penuh kasus ditulis ke IndexedDB dan dibaca ulang SEBELUM dihapus; jika gagal, kasus TIDAK dihapus. Kasus dapat dipulihkan dari modal Integritas Data.
- Tes: `tests/runtime_stage2.py` (10 cek lulus).
### Batasan tahap 2
- Konflik hanya tercatat di perangkat yang mendeteksinya (tidak disinkronkan). Array (vital, obat, dll.) sudah digabung per-ID oleh kode lama; belum ada deteksi konflik untuk edit entri yang sama.
- Verifikasi isi arsip di Drive belum dilakukan (butuh dukungan endpoint Apps Script); yang diverifikasi hanya cadangan lokal.
- Tie waktu sama dari perangkat berbeda: nilai lokal dipertahankan, dicatat sebagai konflik.
- Field `metaUpdatedBy` ikut dikirim ke Firebase; jika Rules Anda memakai `$other: false`, tambahkan field ini.
- Cadangan kasus final belum dibatasi masa simpan.
## Tahap 3 — Smart SBAR & Handover Center
- **Perbaikan keselamatan:** `autoFillSBAR` lama menulis rekomendasi klinis karangan ("nasal kanul 3 lpm, observasi tiap 15 menit"). Dihapus. SBAR kini dibangun dari data tercatat; data kosong = "Belum tersedia"; Recommendation tidak berisi instruksi otomatis.
- Bagian otomatis dan manual dipisah (`[OTOMATIS ...]` / `[CATATAN MANUAL]`); teks lama buatan perawat dan catatan manual dipertahankan saat SBAR diperbarui; idempoten.
- **Handover dua langkah, append-only:** `serah` (ringkasan dibekukan) → `ack` (diterima/klarifikasi) + `catatan`. Tanggung jawab (`patient.nurse`) pindah hanya saat penerimaan; checklist penerimaan wajib lengkap atau pilih klarifikasi (catatan wajib); penerima ≠ penyerah; barcode hanya identifikasi. Riwayat tidak pernah ditimpa. Record lama tetap valid.
- Timeline, CSV, PDF, dan ringkasan audit memakai label status operan.
- File baru `js/handover.js`; cache v7; tes `tests/runtime_stage3.py` (12 cek lulus).
### Tahap 3b — penyelesaian
- Kolom **Diagnosis** dan **Riwayat Penyakit** pada data pasien (form, sinkron, dipakai SBAR/operan).
- **Instruksi Dokter terverifikasi** (tombol di tab PACU): wajib dokter pemberi, isi apa adanya, dan read-back; tersimpan sebagai event `kind: instruksi`. SBAR Recommendation hanya memuat instruksi yang tercatat ini.
- **Penerimaan di PACU**: data Intra-Op otomatis tampil (tanpa input ulang), checklist verifikasi, kondisi saat tiba dari pengamatan langsung, status operan ikut tersimpan; satu kali per kasus.
- **Timeline**: WHO Sign-In (tiap perubahan item), perubahan teknik anestesi, instruksi, dan admisi PACU kini tercatat sebagai event bercap waktu (waktu kejadian terpisah dari waktu pencatatan) dengan badge sendiri.
- Tes: `tests/runtime_stage3b.py` (14 cek lulus); payload sinkron mempertahankan field event baru.
### Batasan yang tersisa
- Sign-In masih 4 item dengan status tercentang/tidak; 4 status (belum diperiksa/sesuai/tidak sesuai/tidak berlaku) dan tindak lanjut ketidaksesuaian belum ada (Part 5B).
- Event terstruktur tampil di daftar "Kejadian"/filter Kejadian; filter timeline per kategori baru belum dibuat.
- Pengirim operan = perawat penanggung jawab, tanpa verifikasi barcode pengirim.
- Tampilan layar HP dan sinkronisasi Firebase nyata antar perangkat belum diuji.

## Tahap 4 — Navigasi 5 tab & dashboard (sebagian dari redesain UI)
- Navigasi utama (bottom nav HP dan sidebar desktop): **Home, Klinis, Operan, Riwayat, Laporan**. ID view lama dipertahankan (Klinis=intraop, Operan=pacu, Riwayat=log), sehingga semua fitur lama tetap terhubung; Master/Pengaturan tetap lewat Akses Cepat dan drawer.
- **Home dashboard** (`js/home.js`): identitas pasien, RM, ID kasus, diagnosis, tindakan, teknik, ASA, alergi (berlabel teks), tahap layanan (dihitung dari data tercatat, tidak menyimpulkan discharge), perawat penanggung jawab, kondisi terakhir, status sinkronisasi, tugas belum selesai, peringatan (ikon + teks), aktivitas terakhir, akses cepat (Pasien baru, Pasien tersimpan, Scan barcode, Monitoring, Operan, PACU). Tanpa pasien aktif: halaman awal lama (pasien baru / terima / daftar) tampil sebagai empty state.
- Tab Operan memuat kartu Handover Center (status operan, serah/terima, penerimaan PACU, instruksi dokter).
- "Pasien baru" hanya melepas kasus dari tampilan; kasus tidak dihapus.
- Cache v8; tes `tests/runtime_stage4.py` (9 cek lulus).
### Belum dikerjakan / belum teruji (tahap 4)
- Redesain visual menyeluruh (palet navy/teal, konsistensi tiap form, form dinamis per teknik anestesi, WHO Sign-In 4-status) belum dikerjakan; tampilan lama dipertahankan.
- Layout HP (overflow horizontal, safe area, keyboard, landscape) BELUM diuji: sandbox tanpa internet sehingga Tailwind CDN tidak termuat. Perlu uji di perangkat nyata atau setelah Tailwind di-vendor.
- Navigasi hanya diuji secara fungsional (5 tab terbuka tanpa error, empty state, escaping).

## Tahap 4B — Tailwind lokal & redesain visual
- **Tailwind lokal:** CDN dihapus; `css/tailwind.css` statis (46 KB) dibangun offline (`tools/build-tailwind.py`). Diverifikasi dengan perbandingan piksel terhadap versi CDN pada 20 tampilan (5 tab × terang/gelap × HP/desktop): identik kecuali antialiasing grafik. `js/tailwind-config.js` dihapus (dipindah ke `tools/` dan `tailwind.config.js`). Cache v9.
- **Redesain (mode terang):** header Deep Navy, latar off-white, teks navy, aksen teal; fokus keyboard terlihat; bottom nav aktif tebal navy.
- **Perbaikan HP (terlihat setelah Tailwind bisa dirender):** nama pasien tidak lagi terjepit lencana; strip vital dan indikator sync satu baris; bar aksi cepat (+Vital/Obat/Cairan/Kejadian) hanya tampil di tab Klinis; input 16 px (cegah zoom iOS) tanpa meluap; pill fase dan sub-tab Laporan muat satu layar; tombol ganda di header SBAR dihapus (ada di kartu Handover Center); tombol "+" header HP dipindah ke Home/drawer; header tablet diringkas; sidebar desktop disejajarkan.
- **Tes layout:** `tests/layout_check.py` — 50 kombinasi (360×640, 390×844, 844×390, 768×1024, 1280×800 × terang/gelap × 5 tab) tanpa overflow horizontal atau error JS.
### Belum dikerjakan
- Form dinamis per teknik anestesi, WHO Sign-In 4-status + tindak lanjut, dan desain ulang isi form Klinis (Askep, obat, cairan) — tampilan form lama dipertahankan, hanya dirapikan.
- Keyboard virtual/elemen tertutup keyboard, koneksi lambat, dan perangkat iOS/Android nyata belum diuji (hanya emulasi Chromium).
- Font Inter/JetBrains Mono belum di-vendor (memakai font sistem bila Google Fonts tak termuat); html2pdf masih dari CDN.
## Login — desain baru (tampilan saja)
- Layar login diganti: header navy + gelombang EKG, kartu mengambang, pill status Firebase. Semua id dan handler auth dipertahankan (`submitLogin`, `submitForgotPassword`, `boot.js`); logika autentikasi tidak diubah.
- Pill Firebase menampilkan kondisi nyata (API Key belum diisi / siap / offline) lewat `updateLoginFbPill()`; tidak ada latensi atau status simulasi.
- Tailwind dibangun ulang; cache service worker naik ke v10.


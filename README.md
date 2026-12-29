# KN-Compressor

Kompres PDF langsung di perangkatmu, file tidak diunggah.

KN-Compressor adalah aplikasi React dan TypeScript untuk mengecilkan satu file PDF langsung di browser. Tidak ada endpoint upload atau backend pemrosesan. File diproses dengan Web Worker dan tidak disimpan ke localStorage, IndexedDB, atau Cache Storage.

## Fitur dan batasan

- Menerima satu PDF maksimal 100 MB, melalui pilih file atau drag-and-drop.
- Memeriksa header dan struktur PDF, menolak PDF rusak serta PDF berpassword.
- Menampilkan ukuran asli, jumlah halaman, target MB, progress, dan preview halaman pertama.
- Tahap pertama mengoptimalkan struktur/stream PDF tanpa kehilangan kualitas. Setelah itu, pengguna memilih apakah akan menerapkan DPI dan batas ukuran.
- DPI maksimum dapat diatur dari 36 sampai 600 (default 150). Jika batas ukuran belum tercapai, DPI gambar yang didukung otomatis diturunkan sampai 36; DPI yang diminta dan yang diterapkan ditampilkan di hasil. Gambar JPEG dan gambar Flate sederhana DeviceRGB/DeviceGray 8-bit di-resample berdasarkan ukuran penempatannya; teks dan vektor tetap objek PDF.
- Gambar dengan transparansi/mask, color space kompleks, inline image, atau filter lain tidak diubah dan jumlahnya dilaporkan.
- Ukuran target adalah batas keras untuk unduhan. Optimasi JPEG mencari kualitas tertinggi yang memenuhi target, dengan kualitas minimum 50 dan DPI minimum 36; jika target tetap gagal, hasil tidak dapat diunduh dan pengguna dapat mengubah pengaturan lalu mencoba lagi.
- Objek PDF yang tidak terjangkau dapat hilang saat penulisan ulang, tetapi deduplikasi umum untuk semua objek identik tidak dijamin.
- Jika target tidak tercapai, file asli tetap tersedia di perangkat tetapi hasil kompresi tidak dapat diunduh. Tanda tangan digital bisa menjadi tidak valid setelah PDF ditulis ulang.
- Hasil unduhan bernama `[nama-asli]_KN-Compressor.pdf`.

## Teknologi dan lisensi

| Komponen | Versi terkunci | Kegunaan | Lisensi |
| --- | --- | --- | --- |
| React / React DOM | 19.3.1 | Antarmuka | MIT |
| Vite | 8.4.6 | Dev server dan build | MIT |
| TypeScript | 5.9.3 | Type-check strict | Apache-2.0 |
| Tailwind CSS | 4.3.5 | Fondasi CSS dan utility tooling | MIT |
| `@mssio/qpdf-wasm` | 1.1.0 | qpdf WASM untuk tulis ulang lossless dan optimasi JPEG | Apache-2.0 |
| qpdf di dalam WASM | 12.4.2 | Pemrosesan struktur PDF | Apache-2.0 |
| `pdfjs-dist` | 6.5.438 | Membaca jumlah halaman dan preview lokal | Apache-2.0 |

qpdf dipilih untuk menulis ulang stream PDF dan menghasilkan object streams tanpa mengirim dokumen ke layanan luar. PDF.js dipakai hanya untuk membaca dan merender preview halaman pertama. Keduanya berjalan dengan aset yang di-host oleh aplikasi; qpdf WASM berada di Web Worker.

Distribusi menyertakan lisensi dan pemberitahuan pihak ketiga qpdf WASM, lisensi PDF.js, React, React DOM, Scheduler, serta lisensi font standar PDF.js. Pertahankan pemberitahuan ini saat mendistribusikan build. Lihat [`public/licenses.html`](./public/licenses.html) dan berkas yang disalin ke `dist/licenses/` oleh script persiapan. Versi dependency aplikasi tidak menggunakan AGPL.

Semua dependency npm dipatok ke versi tepat di [`package.json`](./package.json) dan dikunci transitifnya di [`package-lock.json`](./package-lock.json). CI menjalankan audit atas dependency produksi maupun development.

## Menjalankan lokal

Persyaratan: Node.js 22 dan npm.

```powershell
npm ci
npm run dev
```

Script `dev` menyalin font dan lisensi PDF.js dari dependency lokal ke `public/`, lalu menjalankan Vite. Tidak ada CDN atau font jarak jauh.

Perintah pemeriksaan:

```powershell
npm run typecheck
npm test
npm audit
npm run build
npx vite preview --host 127.0.0.1
```

`npm run build` membuat `dist/` dan menyalin font standar/lisensi yang diperlukan. Berkas salinan di `public/pdfjs-standard-fonts/` dan `public/licenses/` dibuat otomatis dan diabaikan Git.

## Deployment HTTPS dengan Docker

Deployment menyediakan frontend statis lewat Nginx dan TLS otomatis lewat Caddy. Container web tidak membuka port ke host, hanya ke jaringan Compose.

Sebelum menjalankan:

1. Arahkan DNS domain publik ke host Docker.
2. Pastikan port TCP 80/443 dan UDP 443 dapat dijangkau Caddy.
3. Isi variabel `DOMAIN` dengan domain tersebut. Nilai ini bukan secret.
4. Jalankan:

```powershell
$env:DOMAIN = "compressor.example"
docker compose up --build -d
docker compose ps
docker compose logs -f caddy web
```

`compressor.example` adalah domain contoh; ganti dengan domain milikmu. Caddy mengurus sertifikat dan redirect HTTP ke HTTPS. HSTS dikirim oleh Nginx dan hanya akan diterapkan browser setelah respons HTTPS. Jangan menerbitkan container web langsung ke internet tanpa TLS ingress.

Untuk memeriksa konfigurasi dan header:

```powershell
docker compose config
curl.exe -I "https://$env:DOMAIN/"
```

Image membangun aset dengan `npm ci`, lalu menjalankan Nginx sebagai user non-root pada port 8080. Konfigurasi Nginx menetapkan tipe MIME WASM, cache aset fingerprinted, header keamanan, dan health check. Detail header ada di [`deploy/security-headers.conf`](./deploy/security-headers.conf), [`deploy/nginx.conf`](./deploy/nginx.conf), dan konfigurasi TLS di [`deploy/Caddyfile`](./deploy/Caddyfile).

## Header keamanan

Nginx menetapkan:

- CSP: `default-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `form-action 'self'`, `style-src 'self'`, `img-src 'self'`, dan `font-src 'self'`.
- `script-src 'self' 'wasm-unsafe-eval'` untuk mengizinkan kompilasi WebAssembly; tidak ada `unsafe-inline` atau `unsafe-eval`.
- `worker-src 'self'`; tidak ada izin `blob:` dalam CSP.
- HSTS satu tahun, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, dan Permissions-Policy yang menonaktifkan kamera, mikrofon, serta geolokasi.

Preview Vite memakai header yang sama untuk menguji build lokal. Header ini bukan pengganti TLS: deployment publik tetap harus melalui HTTPS.

## Checklist pengujian fungsional dan keamanan

### Fungsi dan error

- [ ] Unggah PDF valid lewat tombol dan drag-and-drop; pastikan ukuran dan jumlah halaman tampil.
- [ ] Coba file non-PDF, PDF rusak, PDF berpassword, file kosong, dan file lebih dari 100 MB; pastikan pesan jelas.
- [ ] Pastikan target desimal lebih dari 0 dan lebih kecil dari ukuran asli; nilai invalid tidak dapat memulai kompresi.
- [ ] Pastikan progress berubah, tombol batal menghentikan worker, dan file asli masih tersedia setelah pembatalan.
- [ ] Pastikan hasil lossless ditampilkan sebelum persetujuan lossy.
- [ ] Tanpa persetujuan, penurunan DPI dan lossy tidak berjalan. Dengan persetujuan, DPI gambar yang didukung sesuai target dan kualitas JPEG tidak di bawah 50.
- [ ] Gunakan target yang tidak mungkin dicapai; pastikan hasil tidak dapat diunduh dan pengguna dapat mengubah target/DPI lalu mencoba lagi.
- [ ] Gunakan PDF yang tidak akan mengecil; pastikan unduhan dinonaktifkan dan file asli tetap tersedia di perangkat.
- [ ] Periksa preview halaman pertama sebelum dan sesudah kompresi, nama file hasil, ukuran, pengurangan, dan peringatan tanda tangan digital.
- [ ] Uji tampilan keyboard, pembaca layar, reduced motion, dan viewport ponsel.

### Verifikasi privasi lewat tab Network

Lakukan uji ini pada deployment HTTPS dan ulangi setelah mengubah dependency, worker, preview, atau konfigurasi server:

1. Buka DevTools → **Network**, aktifkan **Preserve log**, nonaktifkan cache, lalu bersihkan daftar request.
2. Muat halaman, pilih PDF lokal, tunggu preview, kompres, setujui/tolak tahap lossy, dan unduh hasil.
3. Request yang diharapkan hanya aset aplikasi pada origin yang sama: HTML, JS, CSS, worker PDF.js/qpdf, WASM, font standar, lisensi, dan favicon.
4. Pastikan tidak ada request ke origin pihak ketiga, tidak ada `POST`/`PUT` upload, tidak ada request baru saat file dipilih/diproses yang membawa isi file, dan nama file tidak muncul di URL/header request.
5. Filter **Fetch/XHR** dan periksa **Payload/Request**. Tidak boleh ada body file, metadata PDF, atau endpoint upload. Unduhan hasil memakai object URL lokal; itu bukan request upload ke server.
6. Di tab **Application/Storage**, pastikan aplikasi tidak membuat localStorage, IndexedDB, Cache Storage, atau cookie untuk file.
7. Periksa response document/asset mengandung CSP, HSTS pada HTTPS, `nosniff`, dan `no-referrer`. Pastikan console tidak melaporkan pelanggaran CSP saat memuat preview atau mengompres.

Browser tetap meminta aset aplikasi dari server saat pertama kali dibuka; pemeriksaan ini memastikan isi PDF dan hasil kompresi tidak ikut terkirim.

### Audit dependency

Workflow [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) menjalankan `npm ci`, `npm audit --audit-level=low`, typecheck, unit test, dan production build pada push/PR. Audit mencakup dependency runtime dan tooling; tinjau advisori dan perbarui lockfile sebelum merge bila ditemukan vulnerability.
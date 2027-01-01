# Kasir-Toko

Aplikasi kasir berbentuk PWA. Tanpa server cloud, data tetap disimpan hanya di browser perangkat. Untuk memakai data bersama di beberapa perangkat, deploy aplikasi ini ke Railway dan aktifkan sinkronisasi cloud.

## Deploy ke Railway

1. Push perubahan repository ini ke GitHub, lalu buat project Railway dari repository `stphnclayy-lab/Kasir-Toko`.
2. Tambahkan **Volume** pada service dan pasang di `/data`. Volume diperlukan agar data tetap tersimpan saat service dibuat ulang.
3. Tambahkan variables berikut pada service:
   - `DATA_DIR=/data`
   - `ADMIN_PASSWORD` — kata sandi bersama, minimal 12 karakter. Gunakan kata sandi unik yang tidak dipakai untuk akun lain.
   - `SESSION_SECRET` — rahasia sesi acak minimal 32 byte. Buat dengan `openssl rand -hex 32`; masukkan hasilnya ke Railway Variables, jangan ke repository.
4. Deploy dan buat domain publik HTTPS melalui pengaturan Networking Railway.
5. Buka domain Railway dari perangkat utama, pilih **Hubungkan cloud**, lalu masuk dengan kata sandi bersama. Saat cloud masih kosong, pilih **Mulai dengan cloud kosong**. Pilihan ini tidak mengunggah data browser lama; simpan cadangan lokal terlebih dahulu jika diperlukan.
6. Buka domain yang sama di HP/laptop lain, masuk dengan kata sandi yang sama, lalu pilih **Muat data cloud** jika browser perangkat tersebut memiliki data lokal lama.

Railway membaca `railway.json` untuk perintah start dan health check. Aplikasi menyajikan frontend dan API dari satu service; tidak perlu service frontend terpisah. Simpan rahasia hanya di Railway Variables.

## Perilaku sinkronisasi

- Produk, stok, pengaturan, riwayat, ringkasan penjualan, PIN pemilik, dan foto QRIS dibagikan melalui cloud. Isi keranjang tetap lokal per perangkat.
- Kata sandi cloud memberi akses edit kepada siapa pun yang memilikinya. PIN pemilik di aplikasi tetap merupakan pengaman menu, bukan akun pengguna.
- Perubahan dikirim otomatis saat online; saat koneksi putus, perubahan tetap disimpan lokal dan dicoba lagi setelah tersambung.
- Jika dua perangkat mengubah data bersamaan, aplikasi meminta pengguna memilih versi. Perangkat tidak menimpa versi lain secara diam-diam.
- Untuk penyimpanan berbasis file ini, jalankan **satu replica** service dan gunakan Volume Railway di `/data`.
- Google Sheets tetap fitur terpisah untuk laporan nota satu arah.

Mode lokal tetap tersedia untuk penggunaan tanpa server cloud. Data lokal dan cloud tidak digabung otomatis; gunakan fitur cadangan aplikasi saat perlu memindahkan data.

## Pengembangan lokal

```sh
ADMIN_PASSWORD='kata-sandi-lokal-minimal-12' \
SESSION_SECRET="$(openssl rand -hex 32)" \
npm start
```

Buka `http://localhost:3000`. Jalankan tes backend dengan `npm test`.

## UI design skill

This repository includes the `unslop` agent skill in `.agents/skills/unslop/`. Copilot can use it when asked to audit or polish the app's UI. It is licensed under CC BY 4.0; attribution and the upstream license are included with the skill. Installing the skill does not automatically change the application.

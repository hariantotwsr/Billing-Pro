# Node.js MikroTik RADIUS Server & Billing Sederhana

Ini adalah implementasi server RADIUS sederhana menggunakan Node.js dan SQLite, dirancang untuk diintegrasikan dengan MikroTik. Dilengkapi dengan fitur dasar untuk billing (berbasis paket kecepatan/waktu) dan persiapan untuk integrasi WhatsApp Gateway.

## Fitur Utama

-   **Autentikasi & Otorisasi:** Mengautentikasi pengguna melalui database SQLite, mendukung autentikasi Hotspot dan PPPoE.
-   **Manajemen Paket:** Mendukung paket layanan dengan `Mikrotik-Rate-Limit` dan `Session-Timeout` yang diambil dari database `plans`.
-   **Akuntansi Sesi:** Mencatat sesi pengguna (mulai, update interim, berhenti) di database `radacct`.
-   **Konfigurasi Fleksibel:** Pengaturan melalui file `.env`.
-   **Persiapan WhatsApp Gateway:** Modul terpisah menggunakan Baileys untuk notifikasi.

## Persiapan Environment (di STB seperti HG860P dengan Armbian)

Pastikan STB Anda sudah terpasang Node.js, NPM, Git, dan PM2.

```bash
# Update repository
sudo apt update

# Install Node.js & NPM (Gunakan versi LTS yang direkomendasikan)
sudo apt install -y nodejs npm git

# Install PM2 secara global untuk manajemen proses
sudo npm install -g pm2
```

## Download & Install Proyek

```bash
# Download dan jalankan script instalasi
# Pastikan Anda berada di direktori home pengguna atau lokasi yang mudah diakses.
wget https://raw.githubusercontent.com/lakuapik/nodejs-mikrotik-radius-server/main/install.sh -O install.sh
chmod +x install.sh
sudo ./install.sh
```
Script `install.sh` akan mengunduh repositori, menginstal semua dependensi, dan menyiapkan aplikasi menggunakan PM2 secara otomatis.

## Konfigurasi Server

Setelah menjalankan `install.sh`, file `.env` mungkin sudah dibuat dari `.env.example`.
Edit file `.env` di root proyek Anda untuk mengatur konfigurasi penting:

```env
# Radius Server Configuration
RADIUS_SECRET=testing123 # Ganti dengan secret yang kuat dan unik!
RADIUS_PORT=1812

# Database Configuration (SQLite untuk STB dengan RAM terbatas)
# Lokasi file database SQLite. Pastikan direktori 'database' dibuat.
DB_PATH=./database/radius.sqlite

# Web Admin Configuration (Untuk Dashboard dan Manajemen Web)
WEB_ADMIN_USER=admin
WEB_ADMIN_PASS=admin123 # Ganti dengan password yang kuat!

# MikroTik API Configuration (Untuk komunikasi dengan MikroTik Router)
MIKROTIK_HOST=192.168.88.1 # Ganti dengan IP MikroTik Anda
MIKROTIK_USERNAME=admin
MIKROTIK_PASSWORD= # Kosongkan jika tidak ada password
MIKROTIK_API_PORT=8728 # Port default untuk MikroTik API (pastikan diaktifkan di MikroTik pada service IP > Services)
```

```env
# Radius Server Configuration
RADIUS_SECRET=testing123 # Ganti dengan secret yang kuat dan unik!
RADIUS_PORT=1812

# Database Configuration (SQLite untuk STB dengan RAM terbatas)
# Lokasi file database SQLite. Pastikan direktori 'database' dibuat.
DB_PATH=./database/radius.sqlite
```

Anda mungkin perlu membuat direktori `database` secara manual jika belum ada:
```bash
mkdir -p database
```

## Menjalankan Server dengan PM2

Untuk menjalankan aplikasi di background dan memastikan otomatis restart saat STB dinyalakan (reboot), gunakan PM2:

```bash
# Jalankan SERVER RADIUS (server.js) dengan PM2
pm2 start server.js --name "radius-server"

# Jalankan WHATSAPP GATEWAY (whatsappGateway.js) dengan PM2
# Catatan: Ini akan meminta Anda untuk memindai QR Code di terminal saat pertama kali dijalankan.
pm2 start whatsappGateway.js --name "whatsapp-gateway"

# Simpan konfigurasi PM2 agar aplikasi otomatis jalan saat startup
pm2 save

# Aktifkan startup script PM2 (ikuti instruksi yang muncul)
# Ini akan menghasilkan perintah yang perlu Anda jalankan untuk setup startup script.
# Contoh: sudo env PATH=$PATH:/usr/bin /usr/lib/node_modules/pm2/bin/pm2 startup systemd -u <user> --hp /home/<user>
pm2 startup
```

## Konfigurasi MikroTik

1.  **Tambahkan Server RADIUS:**
    ```
    /radius add service=login,ppp,hotspot address=<IP_STB> secret=<RADIUS_SECRET_ANDA> authentication-port=1812 accounting-port=1813 timeout=300ms
    ```
    Ganti `<IP_STB>` dengan alamat IP Armbian STB Anda, dan `<RADIUS_SECRET_ANDA>` dengan secret yang sama seperti di file `.env`.

2.  **Konfigurasi Service (Contoh Hotspot):**
    ```
    /ip hotspot profile set default use-radius=yes
    ```
    Atau untuk PPPoE Server:
    ```
    /ppp secret set numbers=0,1 use-radius=yes
    /ppp profile set default use-radius=yes
    ```

## Manajemen Pengguna & Paket (Billing)

Secara default, aplikasi akan membuat:
*   Paket `default` dengan kecepatan 1Mbps (upload/download), batas sesi 24 jam (86400 detik), dan update akuntansi setiap 5 menit (300 detik).
*   User `testuser` dengan password `testpass` yang terhubung ke paket `default`.

Anda dapat menambahkan atau mengelola pengguna dan paket secara langsung di database SQLite (`radius.sqlite`) menggunakan tool seperti `sqlite3` CLI atau GUI client.

**Mengelola Paket (tabel `plans`):**
```bash
sqlite3 database/radius.sqlite
-- Melihat semua paket
SELECT * FROM plans;
-- Menambahkan paket baru (misal: "Paket_2M", 2Mbps Upload/Download, tanpa batas sesi, update 5 menit)
INSERT INTO plans (name, rate_limit, session_timeout, acct_interim_interval) VALUES ('Paket_2M', '2M/2M', NULL, 300);
-- Mengupdate paket (misal: mengubah rate_limit paket default)
UPDATE plans SET rate_limit = '512K/512K' WHERE name = 'default';
.quit
```
**Mengelola Pengguna (tabel `users`):**
```bash
sqlite3 database/radius.sqlite
-- Melihat semua pengguna
SELECT * FROM users;
-- Menambahkan pengguna baru dan mengaitkannya ke paket "Paket_2M"
INSERT INTO users (username, password, groupname) VALUES ('userbaru', 'passbaru', 'Paket_2M');
-- Mengubah paket pengguna
UPDATE users SET groupname = 'Paket_2M' WHERE username = 'testuser';
.quit
```

## Integrasi WhatsApp Gateway (Baileys)

File `whatsappGateway.js` menyediakan fungsionalitas untuk mengirim notifikasi WhatsApp menggunakan Baileys. Ini berjalan sebagai aplikasi Node.js terpisah.

**Cara Kerja:**
1.  Saat pertama kali dijalankan, `whatsappGateway.js` akan menampilkan QR Code di terminal. Pindai QR ini menggunakan aplikasi WhatsApp di ponsel Anda (Pengaturan > Perangkat Tertaut > Tautkan Perangkat).
2.  Setelah terhubung, sesi akan disimpan di folder `./whatsapp_session`.
3.  Modul ini menyediakan fungsi `sendMessage(jid, text)` yang bisa Anda panggil.
4.  **Penting:** Untuk integrasi dengan sistem billing, Anda perlu membangun API (`REST API`) di atas `whatsappGateway.js` atau sistem antrean pesan, agar aplikasi billing utama Anda dapat memicu pengiriman pesan WhatsApp.

**Langkah-langkah Penggunaan:**
1.  Jalankan `whatsappGateway.js` menggunakan PM2 (sudah diatur oleh `install.sh`).
2.  Pindai QR Code yang muncul di terminal (gunakan `pm2 logs whatsapp-gateway` untuk melihat log).
3.  Setelah terkoneksi, Anda bisa memodifikasi `whatsappGateway.js` untuk menambahkan API endpoint atau logika lain untuk memicu pengiriman pesan.

## Fitur Web Dashboard & Billing (Dalam Pengembangan)

Project ini sedang dalam pengembangan untuk menambahkan:
-   **Dashboard:** Menampilkan status online/offline pengguna PPPoE & Hotspot, daftar pengguna, dan informasi traffic dari MikroTik.
-   **Manajemen Hotspot:** Untuk menambah, mengedit, menghapus, dan mencetak voucher/user Hotspot.
-   **Manajemen Pengguna PPPoE:** Untuk mengelola pengguna, termasuk fitur isolir (suspensi) dan buka isolir, serta setting paket bulanan.
-   **Sistem Billing Lengkap:** Untuk mengelola invoice, pembayaran, dan laporan keuangan.
-   **Pengaturan:** Untuk mengelola kredensial admin web, pengaturan MikroTik API, dan WhatsApp Gateway.

Fitur-fitur ini akan dapat diakses melalui browser web setelah implementasi selesai. Port default yang direncanakan untuk aplikasi web adalah `3000`.

## Cronjob (Dalam Pengembangan)

Fitur cronjob terjadwal untuk manajemen billing akan diimplementasikan, meliputi:
1.  **Pembuatan Invoice:** Secara otomatis membuat invoice baru H-14 sebelum tanggal jatuh tempo.
2.  **Reminder WhatsApp:** Mengirim pengingat pembayaran via WhatsApp H-7 sebelum tanggal jatuh tempo.
3.  **Jadwal Isolir:** Menetapkan status isolasi (misalnya dengan profil MikroTik "isolir") dan mengirim reminder WhatsApp H+5 setelah jatuh tempo jika belum bayar.
4.  **Jadwal Buka Isolir:** Mengembalikan pengguna ke paket sebelumnya setelah pembayaran terkonfirmasi.
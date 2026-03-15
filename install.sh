#!/bin/bash

# --- Variabel Konfigurasi ---
REPO_URL="https://github.com/lakuapik/nodejs-mikrotik-radius-server.git"
PROJECT_DIR="nodejs-mikrotik-radius-server"
APP_MAIN_FILE="server.js" # File utama aplikasi Node.js
PM2_APP_NAME="radius-billing"

# Warna untuk output
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

echo -e "${GREEN}--- Memulai Instalasi Node.js MikroTik RADIUS Server di Armbian ---${NC}"

# --- Fungsi untuk pesan log ---
log_info() {
    echo -e "${GREEN}[INFO] $1${NC}"
}

log_warn() {
    echo -e "${YELLOW}[WARN] $1${NC}"
}

log_error() {
    echo -e "${RED}[ERROR] $1${NC}"
    exit 1
}

# --- 1. Update dan Upgrade Sistem ---
log_info "Memperbarui daftar paket dan mengupgrade sistem..."
sudo apt update || log_error "Gagal memperbarui daftar paket."
sudo apt upgrade -y || log_error "Gagal mengupgrade sistem."
log_info "Sistem berhasil diupdate dan diupgrade."

# --- 2. Install Node.js, NPM, dan Git ---
log_info "Memeriksa dan menginstal Node.js, NPM, dan Git..."

# Cek apakah Node.js sudah terinstal
if command -v node &> /dev/null; then
    log_warn "Node.js sudah terinstal. Memastikan versi LTS dan menginstal ulang jika diperlukan."
    # Cek versi dan install ulang jika versi tidak sesuai harapan (opsional, untuk kesederhanaan kita install ulang)
    sudo apt remove -y nodejs npm
fi

# Install Node.js LTS dari repo default Armbian/Debian
sudo apt install -y nodejs npm git || log_error "Gagal menginstal Node.js, NPM, atau Git."
log_info "Node.js, NPM, dan Git berhasil diinstal."
node -v
npm -v

# --- 3. Install PM2 secara Global ---
log_info "Memeriksa dan menginstal PM2 secara global..."
if command -v pm2 &> /dev/null; then
    log_warn "PM2 sudah terinstal. Mengupdate PM2."
    sudo npm install -g pm2 || log_error "Gagal mengupdate PM2."
else
    sudo npm install -g pm2 || log_error "Gagal menginstal PM2."
fi
log_info "PM2 berhasil diinstal/diupdate."
pm2 -v

# --- 4. Kloning Repositori & Instal Dependensi Proyek ---
log_info "Mengecek direktori proyek: $PROJECT_DIR"
if [ -d "$PROJECT_DIR" ]; then
    log_warn "Direktori '$PROJECT_DIR' sudah ada."
    read -p "Apakah Anda ingin menghapus direktori yang ada dan mengkloning ulang? (y/N): " choice
    if [[ "$choice" =~ ^[Yy]$ ]]; then
        log_info "Menghapus direktori yang sudah ada..."
        rm -rf "$PROJECT_DIR" || log_error "Gagal menghapus direktori '$PROJECT_DIR'."
        log_info "Mengkloning repositori '$REPO_URL'..."
        git clone "$REPO_URL" || log_error "Gagal mengkloning repositori."
    else
        log_info "Melewati kloning. Menggunakan direktori yang sudah ada."
        # Update existing repository
        cd "$PROJECT_DIR" || log_error "Gagal masuk ke direktori '$PROJECT_DIR'."
        log_info "Melakukan pull perubahan terbaru dari repositori..."
        git pull origin main || log_error "Gagal melakukan git pull."
        cd .. # Kembali ke direktori sebelumnya
    fi
else
    log_info "Mengkloning repositori '$REPO_URL'..."
    git clone "$REPO_URL" || log_error "Gagal mengkloning repositori."
fi

log_info "Masuk ke direktori proyek dan menginstal dependensi..."
cd "$PROJECT_DIR" || log_error "Gagal masuk ke direktori '$PROJECT_DIR'."

# Install library dengan --production agar lebih ringan
npm install --production || log_error "Gagal menginstal dependensi proyek."
log_info "Dependensi proyek berhasil diinstal."

# --- 5. Konfigurasi Database (SQLite) dan .env ---
log_info "Memeriksa dan membuat file .env..."
if [ ! -f .env ]; then
    log_info "File .env tidak ditemukan. Membuat file .env dengan konfigurasi default SQLite."
    cat <<EOF > .env
# Radius Server Configuration
RADIUS_SECRET=testing123 # Ganti dengan secret yang kuat dan unik!
RADIUS_PORT=1812

# Database Configuration (SQLite direkomendasikan untuk STB dengan RAM terbatas)
DB_DIALECT=sqlite
DB_STORAGE=./database/radius.sqlite

# MikroTik API Configuration
MIKROTIK_HOST=YOUR_MIKROTIK_IP
MIKROTIK_USER=YOUR_MIKROTIK_API_USER
MIKROTIK_PASS=YOUR_MIKROTIK_API_PASSWORD

# Web Admin Panel Configuration
WEB_ADMIN_USER=admin
WEB_ADMIN_PASS=securepassword # Ganti dengan password yang kuat!
WEB_PORT=3000

# WhatsApp Gateway Configuration (Baileys)
WA_SESSION_DIR=./whatsapp_session
WA_GROUP_ID=YOUR_WHATSAPP_GROUP_ID # Opsional, untuk notifikasi ke grup
WA_REMINDER_MESSAGE="Halo, tagihan internet Anda akan jatuh tempo pada {DUE_DATE}. Segera lakukan pembayaran untuk menghindari pemutusan layanan. Terima kasih."
WA_ISOLATION_MESSAGE="Halo, layanan internet Anda telah diisolasi karena tagihan belum dibayar. Mohon segera lakukan pembayaran. Terima kasih."
WA_OPEN_ISOLATION_MESSAGE="Halo, layanan internet Anda telah diaktifkan kembali. Terima kasih atas pembayarannya."

# Cron Job Schedules (Menggunakan format cron: menit jam hari_bulan bulan hari_minggu)
# Contoh: 0 0 * * * = setiap tengah malam
CRON_INVOICE_GENERATE="0 0 14 * * *" # H-14 duedate
CRON_REMINDER_H7="0 0 7 * * *"     # H-7 duedate
CRON_ISOLATE_H5="0 0 5 * * *"      # H+5 duedate
CRON_UNISOLATE="0 0 0 * * *"      # Contoh: setiap tengah malam (sesuaikan dengan logika aplikasi)

EOF
    log_info "File .env berhasil dibuat. ${YELLOW}MOHON EDIT FILE .env INI DENGAN DATA YANG SESUAI SEBELUM MENJALANKAN APLIKASI!${NC}"
else
    log_warn "File .env sudah ada. Pastikan semua konfigurasi (RADIUS, DB, MikroTik, Admin Web, WA Gateway, Cron) sudah benar dan terisi."
    log_info "Contoh konfigurasi penting yang harus ada di .env:"
    echo "  RADIUS_SECRET=testing123"
    echo "  DB_DIALECT=sqlite"
    echo "  DB_STORAGE=./database/radius.sqlite"
    echo "  MIKROTIK_HOST=YOUR_MIKROTIK_IP"
    echo "  MIKROTIK_USER=YOUR_MIKROTIK_API_USER"
    echo "  MIKROTIK_PASS=YOUR_MIKROTIK_API_PASSWORD"
    echo "  WEB_ADMIN_USER=admin"
    echo "  WEB_ADMIN_PASS=securepassword"
    echo "  WA_SESSION_DIR=./whatsapp_session"
    echo "  WA_REMINDER_MESSAGE=\"...\""
    echo "  CRON_INVOICE_GENERATE=\"0 0 14 * * *\""
fi

# Pastikan direktori database ada jika menggunakan SQLite
mkdir -p database || log_error "Gagal membuat direktori 'database'."

# Inisialisasi database (server.js akan membuat tabel jika belum ada pada saat startup)
log_info "Database (SQLite) akan diinisialisasi saat aplikasi pertama kali dijalankan oleh PM2."

# --- 6. Menjalankan Server dengan PM2 ---
log_info "Menjalankan aplikasi '$APP_MAIN_FILE' dengan PM2..."
pm2 start "$APP_MAIN_FILE" --name "$PM2_APP_NAME" || log_error "Gagal memulai aplikasi dengan PM2."
pm2 save || log_error "Gagal menyimpan konfigurasi PM2."

# Konfigurasi PM2 agar otomatis jalan saat boot (reboot)
log_info "Mengatur PM2 agar aplikasi otomatis berjalan saat boot sistem..."
# pm2 startup akan menampilkan perintah yang perlu dijalankan dengan sudo
PM2_STARTUP_CMD=$(pm2 startup | tail -n 1) # Ambil baris terakhir yang berisi perintah sudo
if [[ $PM2_STARTUP_CMD == sudo* ]]; then
    eval "$PM2_STARTUP_CMD" || log_error "Gagal menjalankan perintah PM2 startup."
else
    log_warn "PM2 startup command tidak ditemukan atau tidak sesuai. Mohon jalankan 'pm2 startup' secara manual."
fi
log_info "PM2 startup configuration berhasil."

# --- Instruksi Pasca-Instalasi ---
echo -e "${GREEN}--- Instalasi Selesai! ---${NC}"
log_info "Anda sekarang dapat memeriksa status aplikasi dengan: ${YELLOW}pm2 status${NC}"
log_info "Untuk melihat log aplikasi: ${YELLOW}pm2 logs $PM2_APP_NAME${NC}"
log_info "Untuk menghentikan aplikasi: ${YELLOW}pm2 stop $PM2_APP_NAME${NC}"
log_info "Untuk me-restart aplikasi: ${YELLOW}pm2 restart $PM2_APP_NAME${NC}"

echo -e "${YELLOW}--- LANGKAH PENTING SELANJUTNYA ---${NC}"
echo -e "${YELLOW}1. EDIT FILE .env:${NC} Pastikan Anda telah mengedit file ${YELLOW}'./$PROJECT_DIR/.env'${NC} dengan secret RADIUS, kredensial MikroTik API, kredensial admin web, dan konfigurasi WhatsApp Gateway yang benar."
echo -e "${YELLOW}2. INISIALISASI WHATSAPP GATEWAY:${NC} Jika Anda menggunakan WA Gateway, jalankan: ${YELLOW}pm2 logs $PM2_APP_NAME${NC} untuk melihat QR code Baileys dan scan dengan aplikasi WhatsApp Anda. Pastikan 'WA_SESSION_DIR' di .env sudah benar."
echo -e "${YELLOW}3. AKSES WEB ADMIN:${NC} Setelah mengonfigurasi .env dan me-restart PM2 (pm2 restart $PM2_APP_NAME), Anda dapat mengakses panel admin melalui browser di ${YELLOW}http://<IP_STB_ANDA>:${WEB_PORT}${NC} (default port 3000)."
echo -e "${YELLOW}4. KONFIGURASI MIKROTIK:${NC} Pastikan MikroTik Anda dikonfigurasi sebagai RADIUS Client dan menggunakan RADIUS untuk Hotspot/PPPoE. (Lihat dokumentasi proyek)"
echo -e "${YELLOW}5. DATABASE:${NC} Tabel database akan dibuat secara otomatis pada startup aplikasi. Anda dapat memeriksa file database di ${YELLOW}'./$PROJECT_DIR/database/radius.sqlite'${NC}."

log_info "Selamat menggunakan Node.js MikroTik RADIUS Server!"
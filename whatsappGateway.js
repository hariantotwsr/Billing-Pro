const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('baileys');
const pino = require('pino');
const path = require('path');
const fs = require('fs');

const SESSION_DIR = './whatsapp_session'; // Directory to store WhatsApp session files

// Ensure session directory exists
if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR);
}

const startSock = async () => {
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const { version, is          latest } = await fetchLatestBaileysVersion();
    console.log(`using Baileys v${version.join('.')}, is latest: ${isLatest}`);

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }), // Set to 'debug' for more verbose logging
        printQRInTerminal: true,
        auth: state,
        browser: ['Node.js Baileys', 'Chrome', '3.0']
    });

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            console.log('Scan this QR code with your WhatsApp app:');
            // You might want to display QR code graphically in a real app,
            // or use a library to generate it as an image.
        }
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('connection closed due to ', lastDisconnect.error, ', reconnecting ', shouldReconnect);
            // reconnect if not logged out
            if (shouldReconnect) {
                startSock();

// Juga ekspor startSock jika ada kebutuhan untuk menginisialisasi ulang dari luar,
// atau untuk memastikan gateway berjalan saat server utama memulai.
module.exports.startWhatsAppGateway = startSock;
            } else {
                console.log('Logged out, please delete session files and restart to re-authenticate.');
                // Optionally, delete session files here
                // fs.rmSync(SESSION_DIR, { recursive: true, force: true });
            }
        } else if (connection === 'open') {
            console.log('opened connection');
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // Fungsi untuk mengirim pesan
    const sendMessage = async (jid, text) => {
        if (!sock || !sock.user) {
            console.warn('WhatsApp client is not connected. Cannot send message to', jid);
            return false;
        }
        try {
            await sock.presenceSubscribe(jid);
            await sock.sendChatPresence(jid, 'composing');
            // Menunggu sebentar untuk simulasi mengetik, opsional
            // await new Promise(resolve => setTimeout(resolve, Math.random() * 10000)); 
            await sock.sendMessage(jid, { text });
            console.log(`Message sent to ${jid}: "${text}"`);
            return true;
        } catch (error) {
            console.error(`Failed to send message to ${jid}:`, error);
            return false;
        }
    };

    // Ekspor fungsi sendMessage agar bisa dipanggil dari modul lain
    module.exports.sendMessage = sendMessage;

    // This is just an example. In a real billing system, you would expose this
    // via an API or a message queue for your main billing application to use.
    // For instance, a simple API:
    // const express = require('express');
    // const app = express();
    // app.use(express.json());
    // app.post('/send-whatsapp', async (req, res) => {
    //     const { to, message } = req.body; // 'to' should be in WhatsApp JID format (e.g., '6281234567890@s.whatsapp.net')
    //     if (!to || !message) {
    //         return res.status(400).send({ error: 'Missing "to" or "message" in body' });
    //     }
    //     await sendMessage(to, message);
    //     res.status(200).send({ success: true, message: 'Message sent' });
    // });
    // app.listen(3001, () => console.log('WhatsApp Gateway API listening on port 3001'));

    console.log('WhatsApp Gateway is ready. Wait for QR scan if it\'s the first time.');
    console.log('You can use the `sendMessage(jid, text)` function to send messages once connected.');
    // Example after connection opens:
    // setTimeout(() => {
    //     sendMessage('6281234567890@s.whatsapp.net', 'Halo dari Baileys Gateway!'); // Ganti dengan nomor tujuan
    // }, 30000); // Send after 30 seconds, assuming connection is established
};

startSock();
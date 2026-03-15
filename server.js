const dgram = require('dgram');
const sqlite3 = require('sqlite3').verbose();
const dotenv = require('dotenv');
const cron = require('node-cron');
const { sendMessage, startWhatsAppGateway } = require('./whatsappGateway');

// Web Admin Imports
const express = require('express');
const bodyParser = require('body-parser');
const MikroTik = require('node-mikrotik'); // Import node-mikrotik

dotenv.config();

const RADIUS_SECRET = process.env.RADIUS_SECRET || 'testing123';
const RADIUS_PORT = parseInt(process.env.RADIUS_PORT, 10) || 1812;
const dbPath = process.env.DB_PATH || './database/radius.sqlite';

// Web Admin Configuration
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'adminpass';
const WEB_PORT = parseInt(process.env.WEB_PORT, 10) || 3000;

// MikroTik Configuration
const MIKROTIK_HOST = process.env.MIKROTIK_HOST;
const MIKROTIK_USERNAME = process.env.MIKROTIK_USERNAME;
const MIKROTIK_PASSWORD = process.env.MIKROTIK_PASSWORD;

// RADIUS Server setup
const server = dgram.createSocket('udp4');

// Express App setup
const app = express();
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public')); // Serve static files from 'public' directory

// Simple Admin Authentication Middleware for Web API
const authenticateAdmin = (req, res, next) => {
  const { username, password } = req.body; // Assuming login via POST for simplicity
  if (req.originalUrl === '/api/admin/login' || (req.headers.authorization && req.headers.authorization === `Basic ${Buffer.from(`${ADMIN_USERNAME}:${ADMIN_PASSWORD}`).toString('base64')}`)) {
    next();
  } else {
    res.status(401).send('Unauthorized');
  }
};
// Apply authentication to all /api routes except login
app.use('/api', (req, res, next) => {
  if (req.originalUrl === '/api/admin/login') {
    return next();
  }
  authenticateAdmin(req, res, next);
});

// MikroTik Connection Helper
const getMikrotikConnection = async () => {
  if (!MIKROTIK_HOST || !MIKROTIK_USERNAME || !MIKROTIK_PASSWORD) {
    throw new Error("MikroTik credentials not configured in .env");
  }
  const connection = new MikroTik({
    host: MIKROTIK_HOST,
    user: MIKROTIK_USERNAME,
    password: MIKROTIK_PASSWORD,
    port: 8728, // Default API port
    timeout: 5 // seconds
  });
  await connection.connect();
  return connection;
};

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Error opening database:', err.message);
  } else {
    console.log('Connected to the SQLite database.');
    db.run(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      groupname TEXT DEFAULT 'default',
      whatsapp_number TEXT, -- Tambahan untuk nomor WhatsApp
      due_date DATETIME, -- Tanggal jatuh tempo billing
      original_groupname TEXT, -- Menyimpan groupname asli sebelum diisolir
      is_isolated INTEGER DEFAULT 0, -- 0 = tidak, 1 = ya
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      rate_limit TEXT,
      session_timeout INTEGER,
      acct_interim_interval INTEGER DEFAULT 300, -- Interval untuk update akuntansi (detik)
      message_on_reject TEXT, -- Pesan khusus jika plan ini menolak akses (misal: "Anda terisolasi")
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS radacct (
      radacctid INTEGER PRIMARY KEY AUTOINCREMENT,
      acctsessionid TEXT NOT NULL,
      acctuniqueid TEXT UNIQUE NOT NULL, -- Harus UNIQUE untuk mencegah duplikasi
      username TEXT NOT NULL,
      groupname TEXT,
      realm TEXT,
      nasipaddress TEXT NOT NULL,
      nasportid TEXT,
      nasporttype TEXT,
      acctstarttime DATETIME,
      acctupdatetime DATETIME,
      acctstoptime DATETIME,
      acctsessiontime INTEGER,
      acctinputoctets INTEGER,
      acctoutputoctets INTEGER,
      calledstationid TEXT,
      callingstationid TEXT,
      servicetype TEXT,
      framedinipaddress TEXT,
      connectinfo_start TEXT,
      connectinfo_stop TEXT,
      acctterminatecause TEXT,
      servicestarttime DATETIME
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      invoice_number TEXT UNIQUE NOT NULL,
      amount REAL NOT NULL,
      issue_date DATETIME DEFAULT CURRENT_TIMESTAMP,
      due_date DATETIME NOT NULL,
      status TEXT DEFAULT 'pending', -- pending, paid, overdue, cancelled
      paid_date DATETIME,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`);
    console.log('Database tables checked/created.');
  }
});

server.on('error', (err) => {
  console.error(`server error:\n${err.stack}`);
  server.close();
});

server.on('message', async (msg, rinfo) => {
  console.log(`\nRADIUS message from ${rinfo.address}:${rinfo.port}`);

  // Basic RADIUS packet parsing (simplified for demonstration)
  // In a real RADIUS server, you'd use a proper RADIUS library like 'node-radius'
  // to parse and construct packets. This example assumes basic Access-Request handling.

  const code = msg.readUInt8(0);
  const identifier = msg.readUInt8(1);
  const length = msg.readUInt16BE(2);
  const authenticator = msg.slice(4, 20);
  const attributes = msg.slice(20, length);

  console.log(`Code: ${code}, Identifier: ${identifier}, Length: ${length}`);

  if (code === 1) { // Access-Request
    let username = '';
    let password = '';
    let nasIpAddress = rinfo.address; // Use the sender's IP as NAS-IP-Address if not explicitly in attributes

    // Parse attributes
    let offset = 0;
    while (offset < attributes.length) {
      const type = attributes.readUInt8(offset);
      const attrLength = attributes.readUInt8(offset + 1);
      const value = attributes.slice(offset + 2, offset + attrLength);

      if (type === 1) { // User-Name
        username = value.toString('utf8');
      } else if (type === 2) { // User-Password (PAP)
        // PAP password decoding: XOR with Request Authenticator
        password = Buffer.alloc(value.length);
        for (let i = 0; i < value.length; i++) {
          password[i] = value[i] ^ authenticator[i % 16];
        }
        password = password.toString('utf8');
      } else if (type === 4) { // NAS-IP-Address
        // This is a common attribute sent by MikroTik
        nasIpAddress = `${value[0]}.${value[1]}.${value[2]}.${value[3]}`;
      }
      // Add more attribute parsing if needed, e.g., Called-Station-Id, Calling-Station-Id

      offset += attrLength;
    }

    console.log(`Attempting login for Username: ${username}, Password: ${password}, NAS-IP: ${nasIpAddress}`);

    // Check user in database
    db.get("SELECT * FROM users WHERE username = ? AND password = ?", [username, password], (err, row) => {
      if (err) {
        console.error('Database error:', err.message);
        sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 3, []); // Access-Reject
        return;
      }

      if (row) {
        console.log(`User ${username} authenticated successfully.`);

        // Fetch plan details based on user's groupname
        db.get("SELECT * FROM plans WHERE name = ?", [row.groupname], (err, planRow) => {
          let replyAttributes = [];
          if (err) {
            console.error('Database error fetching plan:', err.message);
            sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 3, []); // Access-Reject
            return;
          }

          if (planRow) {
            console.log(`Applying plan '${planRow.name}' for ${username}.`);
            // Jika plan adalah 'isolir' atau sejenisnya, kirim Access-Reject atau atribut yang sangat membatasi
            if (planRow.name === 'isolir') { // Atau kondisi lain untuk menolak akses
                console.log(`User ${username} is in 'isolir' plan. Sending Access-Reject.`);
                if (planRow.message_on_reject) {
                  // Jika ada pesan khusus, bisa ditambahkan ke log atau digunakan di sisi client (jarang didukung)
                  // Untuk RADIUS Access-Reject, tidak ada atribut Reply-Message standar yang akan ditampilkan ke user.
                  console.log(`Isolation message: ${planRow.message_on_reject}`);
                }
                sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 3, []); // Access-Reject
                return;
            }

            if (planRow.rate_limit) {
              // Mikrotik-Rate-Limit: Vendor-Specific Attribute (Vendor 14988)
              const vendorId = Buffer.alloc(4);
              vendorId.writeUInt32BE(14988, 0); // MikroTik Vendor ID
              const vendorAttrType = Buffer.alloc(1);
              vendorAttrType.writeUInt8(1, 0); // Mikrotik-Rate-Limit type
              const vendorAttrLength = Buffer.alloc(1);
              vendorAttrLength.writeUInt8(Buffer.from(planRow.rate_limit, 'ascii').length + 2, 0);
              
              const vendorData = Buffer.concat([vendorAttrType, vendorAttrLength, Buffer.from(planRow.rate_limit, 'ascii')]);
              
              replyAttributes.push({
                type: 26, // Vendor-Specific
                value: Buffer.concat([vendorId, vendorData])
              });
            }
            if (planRow.session_timeout) {
              // Session-Timeout (Type 27)
              const sessionTimeoutBuffer = Buffer.alloc(4);
              sessionTimeoutBuffer.writeUInt32BE(planRow.session_timeout, 0);
              replyAttributes.push({ type: 27, value: sessionTimeoutBuffer });
            }
            if (planRow.acct_interim_interval) {
              // Acct-Interim-Interval (Type 85)
              const interimIntervalBuffer = Buffer.alloc(4);
              interimIntervalBuffer.writeUInt32BE(planRow.acct_interim_interval, 0);
              replyAttributes.push({ type: 85, value: interimIntervalBuffer });
            }
          } else {
            console.log(`No plan found for groupname '${row.groupname}'. Sending basic Access-Accept.`);
          }

          sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 2, replyAttributes); // Access-Accept
        });
      } else {
        console.log(`Authentication failed for user ${username}.`);
        sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 3, []); // Access-Reject
      }
    });
  } else if (code === 4) { // Accounting-Request
    let username = '';
    let acctSessionId = '';
    let acctStatusType = '';
    let acctSessionTime = 0;
    let acctInputOctets = 0;
    let acctOutputOctets = 0;
    let nasIpAddress = rinfo.address;
    let callingStationId = ''; // MAC address of client

    // Parse attributes for Accounting-Request
    let offset = 0;
    while (offset < attributes.length) {
      const type = attributes.readUInt8(offset);
      const attrLength = attributes.readUInt8(offset + 1);
      const value = attributes.slice(offset + 2, offset + attrLength);

      if (type === 1) { // User-Name
        username = value.toString('utf8');
      } else if (type === 40) { // Acct-Status-Type
        const statusType = value.readUInt32BE(0);
        if (statusType === 1) acctStatusType = 'Start';
        else if (statusType === 2) acctStatusType = 'Stop';
        else if (statusType === 3) acctStatusType = 'Interim-Update';
        else acctStatusType = `Unknown (${statusType})`;
      } else if (type === 44) { // Acct-Session-Id
        acctSessionId = value.toString('utf8');
      } else if (type === 46) { // Acct-Session-Time
        acctSessionTime = value.readUInt32BE(0);
      } else if (type === 42) { // Acct-Input-Octets
        acctInputOctets = value.readUInt32BE(0);
      } else if (type === 43) { // Acct-Output-Octets
        acctOutputOctets = value.readUInt32BE(0);
      } else if (type === 4) { // NAS-IP-Address
        nasIpAddress = `${value[0]}.${value[1]}.${value[2]}.${value[3]}`;
      } else if (type === 31) { // Calling-Station-Id (often client MAC address)
        callingStationId = value.toString('utf8');
      }

      offset += attrLength;
    }

    console.log(`Accounting Request for user ${username}, Session ID: ${acctSessionId}, Type: ${acctStatusType}`);
    // console.log(`Input: ${acctInputOctets} bytes, Output: ${acctOutputOctets} bytes, Session Time: ${acctSessionTime}s`);

    const now = new Date().toISOString();

    if (acctStatusType === 'Start') {
      // Periksa apakah sudah ada entri dengan acctuniqueid ini, jika ada, update saja
      // Ini penting jika MikroTik mengirim Start request lebih dari sekali untuk sesi yang sama
      db.run(`INSERT OR IGNORE INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, callingstationid, groupname)
              SELECT ?, ?, ?, ?, ?, ?, users.groupname
              FROM users WHERE users.username = ?`,
        [acctSessionId, acctSessionId, username, nasIpAddress, now, callingStationId, username],
        (err) => {
          if (err) {
            console.error('Error inserting accounting start record:', err.message);
            // Jika INSERT IGNORE gagal karena UNIQUE constraint lain, coba UPDATE
            if (err.message.includes('UNIQUE constraint failed')) {
                db.run(`UPDATE radacct SET acctupdatetime = ?, acctsessiontime = ?, acctinputoctets = ?, acctoutputoctets = ?, acctstarttime = ?
                        WHERE acctuniqueid = ?`,
                    [now, 0, 0, 0, now, acctSessionId],
                    (updateErr) => {
                        if (updateErr) console.error('Error updating existing accounting start record:', updateErr.message);
                        else console.log(`Accounting Start (updated existing) for ${username} recorded.`);
                    });
            }
          } else if (this.changes > 0) { // Check if an actual insert happened
            console.log(`Accounting Start for ${username} recorded.`);
          }
        });
    } else if (acctStatusType === 'Interim-Update') {
      db.run(`UPDATE radacct SET acctupdatetime = ?, acctsessiontime = ?, acctinputoctets = ?, acctoutputoctets = ?
              WHERE acctuniqueid = ?`, // Gunakan acctuniqueid karena itu yang unik
        [now, acctSessionTime, acctInputOctets, acctOutputOctets, acctSessionId],
        (err) => {
          if (err) console.error('Error updating accounting interim record:', err.message);
          // else console.log(`Accounting Interim-Update for ${username} recorded.`); // Terlalu banyak log jika setiap 5 menit
        });
    } else if (acctStatusType === 'Stop') {
      db.run(`UPDATE radacct SET acctstoptime = ?, acctsessiontime = ?, acctinputoctets = ?, acctoutputoctets = ?
              WHERE acctuniqueid = ?`, // Gunakan acctuniqueid
        [now, acctSessionTime, acctInputOctets, acctOutputOctets, acctSessionId],
        (err) => {
          if (err) console.error('Error updating accounting stop record:', err.message);
          else console.log(`Accounting Stop for ${username} recorded.`);
        });
    }

    sendRadiusResponse(rinfo.address, rinfo.port, identifier, authenticator, 5, []); // Accounting-Response
  } else {
    console.log(`Unsupported RADIUS code: ${code}`);
  }
});

// Helper function to send WhatsApp messages safely
const sendWhatsAppMessage = async (whatsappNumber, messageText) => {
  if (!whatsappNumber) {
    console.log('Skipping WhatsApp message: No number provided.');
    return;
  }
  const jid = `${whatsappNumber.replace(/\D/g, '')}@s.whatsapp.net`; // Ensure JID format
  console.log(`Attempting to send WA to ${jid}: ${messageText.substring(0, 50)}...`);
  await sendMessage(jid, messageText);
};

// Helper function to calculate next due date
const calculateNextDueDate = (currentDueDate, billingCycleDays = 30) => {
  const date = currentDueDate ? new Date(currentDueDate) : new Date();
  date.setDate(date.getDate() + billingCycleDays);
  return date.toISOString().split('T')[0]; // Format YYYY-MM-DD
};


function sendRadiusResponse(address, port, identifier, requestAuthenticator, code, attributes) {
  let responseBuffer = Buffer.alloc(4 + 16); // Code, ID, Length, Authenticator

  // Code (Access-Accept: 2, Access-Reject: 3, Accounting-Response: 5)
  responseBuffer.writeUInt8(code, 0);
  // Identifier
  responseBuffer.writeUInt8(identifier, 1);
  // Length (will be updated after attributes are added)
  responseBuffer.writeUInt16BE(0, 2); // Placeholder
  // Response Authenticator (typically XOR with request authenticator and shared secret)
  // For simplicity here, we'll just copy the request authenticator, but a real server
  // would calculate a new one based on the response packet content and shared secret.
  requestAuthenticator.copy(responseBuffer, 4);

  let attributesBuffer = Buffer.concat(attributes.map(attr => {
    let attrValue = Buffer.from(attr.value);
    let attrLength = attrValue.length + 2; // Type + Length + Value
    let buf = Buffer.alloc(attrLength);
    buf.writeUInt8(attr.type, 0);
    buf.writeUInt8(attrLength, 1);
    attrValue.copy(buf, 2);
    return buf;
  }));

  let finalBuffer = Buffer.concat([responseBuffer, attributesBuffer]);
  finalBuffer.writeUInt16BE(finalBuffer.length, 2); // Update length

  server.send(finalBuffer, port, address, (err) => {
    if (err) {
      console.error('Error sending RADIUS response:', err);
    } else {
      console.log(`Sent RADIUS response (Code: ${code}) to ${address}:${port}`);
    }
  });
}

server.on('listening', () => {
  const address = server.address();
  console.log(`RADIUS server listening on ${address.address}:${address.port}`);
  console.log(`RADIUS Secret: ${RADIUS_SECRET}`);
  console.log(`Database Path: ${dbPath}`);
  console.log('--- Initializing Database Data (if not exists) ---');

  // Start the Express app after RADIUS server is listening
  app.listen(WEB_PORT, () => {
    console.log(`Web Admin UI listening on http://localhost:${WEB_PORT}`);
  });
});

// --- WEB ADMIN API ENDPOINTS ---

// API Login
app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
    res.json({ success: true, message: 'Login successful' });
  } else {
    res.status(401).json({ success: false, message: 'Invalid credentials' });
  }
});

// 1. Dashboard
app.get('/api/dashboard', async (req, res) => {
  try {
    const onlineUsers = await new Promise((resolve, reject) => {
      db.all(`SELECT u.username, u.groupname, r.acctupdatetime, r.acctsessiontime, r.acctinputoctets, r.acctoutputoctets, r.nasipaddress, r.callingstationid
              FROM radacct r JOIN users u ON r.username = u.username
              WHERE r.acctstoptime IS NULL ORDER BY r.acctstarttime DESC`, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });

    let mikrotikConnection;
    let hotspotActive = [];
    let pppoeActive = [];
    let interfaceTraffic = [];

    try {
      mikrotikConnection = await getMikrotikConnection();
      hotspotActive = await mikrotikConnection.write('/ip/hotspot/active/print');
      pppoeActive = await mikrotikConnection.write('/ppp/active/print');
      interfaceTraffic = await mikrotikConnection.write('/interface/print', ['=.proplist=name,rx-byte,tx-byte']);
    } catch (mtErr) {
      console.warn("MikroTik API connection failed or data fetch error:", mtErr.message);
      // Continue without MikroTik data if it fails
    } finally {
      if (mikrotikConnection) mikrotikConnection.close();
    }


    res.json({
      success: true,
      data: {
        totalDbUsers: await new Promise((resolve, reject) => db.get("SELECT COUNT(*) as count FROM users", (err, row) => err ? reject(err) : resolve(row.count))).then(row => row.count),
        onlineDbUsers: onlineUsers.length,
        onlineHotspotUsers: hotspotActive.length,
        onlinePppoeUsers: pppoeActive.length,
        onlineUsersDetails: onlineUsers,
        hotspotActiveUsers: hotspotActive,
        pppoeActiveUsers: pppoeActive,
        interfaceTraffic: interfaceTraffic
      }
    });
  } catch (error) {
    console.error('Error fetching dashboard data:', error.message);
    res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
  }
});

// 2. Menu Hotspot (Uses 'users' table in DB)
app.get('/api/hotspot/users', (req, res) => {
  db.all("SELECT id, username, groupname, whatsapp_number, due_date, is_isolated FROM users WHERE groupname NOT LIKE 'pppoe_%' OR groupname IS NULL", [], (err, rows) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, data: rows });
  });
});

app.post('/api/hotspot/users', (req, res) => {
  const { username, password, groupname, whatsapp_number, due_date } = req.body;
  const finalGroupname = groupname || 'default'; // Default to 'default' if not provided
  const calculatedDueDate = due_date || calculateNextDueDate(null, 30); // Default to 30 days from now
  db.run(`INSERT INTO users (username, password, groupname, whatsapp_number, due_date) VALUES (?, ?, ?, ?, ?)`,
    [username, password, finalGroupname, whatsapp_number, calculatedDueDate],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.status(201).json({ success: true, message: 'Hotspot user added', id: this.lastID });
    });
});

app.put('/api/hotspot/users/:id', (req, res) => {
  const { username, password, groupname, whatsapp_number, due_date, is_isolated } = req.body;
  const userId = req.params.id;
  db.run(`UPDATE users SET username = ?, password = ?, groupname = ?, whatsapp_number = ?, due_date = ?, is_isolated = ? WHERE id = ?`,
    [username, password, groupname, whatsapp_number, due_date, is_isolated, userId],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.json({ success: true, message: 'Hotspot user updated', changes: this.changes });
    });
});

app.delete('/api/hotspot/users/:id', (req, res) => {
  db.run(`DELETE FROM users WHERE id = ?`, [req.params.id], function (err) {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, message: 'Hotspot user deleted', changes: this.changes });
  });
});

// Batch Generator for Hotspot Users
app.post('/api/hotspot/users/batch', (req, res) => {
  const { prefix, count, length, groupname, whatsapp_number, due_date_offset_days } = req.body; // e.g., prefix='HS', count=10, length=4 (for '0001')
  if (!prefix || !count || !length) {
    return res.status(400).json({ success: false, message: 'Missing batch parameters (prefix, count, length)' });
  }

  const users = [];
  const stmt = db.prepare(`INSERT INTO users (username, password, groupname, whatsapp_number, due_date) VALUES (?, ?, ?, ?, ?)`);

  for (let i = 1; i <= count; i++) {
    const username = `${prefix}${String(i).padStart(length, '0')}`;
    const password = Math.random().toString(36).substring(2, 8); // Random 6 char password
    const finalGroupname = groupname || 'default';
    const initialDueDate = calculateNextDueDate(null, due_date_offset_days || 30);
    users.push({ username, password, groupname: finalGroupname, whatsapp_number, due_date: initialDueDate });
    stmt.run(username, password, finalGroupname, whatsapp_number, initialDueDate);
  }
  stmt.finalize((err) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.status(201).json({ success: true, message: `${count} Hotspot users generated`, data: users });
  });
});

// 3. Menu User PPPoE (Uses 'users' table in DB)
app.get('/api/pppoe/users', (req, res) => {
  db.all("SELECT id, username, groupname, whatsapp_number, due_date, is_isolated, original_groupname FROM users WHERE groupname LIKE 'pppoe_%' OR groupname='default'", [], (err, rows) => { // Assuming PPPoE users might use specific prefixes or 'default'
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, data: rows });
  });
});

app.post('/api/pppoe/users', (req, res) => {
  const { fullname, username, password, whatsapp_number, groupname, due_date } = req.body; // fullname not stored in users table, just for context
  const finalGroupname = groupname || 'default';
  const calculatedDueDate = due_date || calculateNextDueDate(null, 30);
  db.run(`INSERT INTO users (username, password, groupname, whatsapp_number, due_date) VALUES (?, ?, ?, ?, ?)`,
    [username, password, finalGroupname, whatsapp_number, calculatedDueDate],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.status(201).json({ success: true, message: 'PPPoE user added', id: this.lastID });
    });
});

app.put('/api/pppoe/users/:id', (req, res) => {
  const { username, password, groupname, whatsapp_number, due_date, is_isolated } = req.body;
  const userId = req.params.id;
  db.run(`UPDATE users SET username = ?, password = ?, groupname = ?, whatsapp_number = ?, due_date = ?, is_isolated = ? WHERE id = ?`,
    [username, password, groupname, whatsapp_number, due_date, is_isolated, userId],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.json({ success: true, message: 'PPPoE user updated', changes: this.changes });
    });
});

app.delete('/api/pppoe/users/:id', (req, res) => {
  db.run(`DELETE FROM users WHERE id = ?`, [req.params.id], function (err) {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, message: 'PPPoE user deleted', changes: this.changes });
  });
});

app.post('/api/pppoe/users/:id/isolate', (req, res) => {
  const userId = req.params.id;
  db.get(`SELECT groupname FROM users WHERE id = ?`, [userId], (err, user) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (user.groupname === 'isolir') return res.json({ success: true, message: 'User already isolated' });

    db.run(`UPDATE users SET groupname = 'isolir', original_groupname = ?, is_isolated = 1 WHERE id = ?`,
      [user.groupname, userId],
      function (err) {
        if (err) return res.status(500).json({ success: false, message: err.message });
        res.json({ success: true, message: 'User isolated', changes: this.changes });
      });
  });
});

app.post('/api/pppoe/users/:id/unisolate', (req, res) => {
  const userId = req.params.id;
  db.get(`SELECT original_groupname FROM users WHERE id = ?`, [userId], (err, user) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (!user.original_groupname) return res.status(400).json({ success: false, message: 'User was not previously isolated or original groupname missing' });

    const newDueDate = calculateNextDueDate(new Date().toISOString(), 30); // Set next due date after un-isolation
    db.run(`UPDATE users SET groupname = ?, original_groupname = NULL, is_isolated = 0, due_date = ? WHERE id = ?`,
      [user.original_groupname, newDueDate, userId],
      function (err) {
        if (err) return res.status(500).json({ success: false, message: err.message });
        res.json({ success: true, message: 'User un-isolated', changes: this.changes });
      });
  });
});

// Plan Management (Packages)
app.get('/api/plans', (req, res) => {
  db.all(`SELECT * FROM plans`, [], (err, rows) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, data: rows });
  });
});

app.post('/api/plans', (req, res) => {
  const { name, rate_limit, session_timeout, acct_interim_interval, message_on_reject } = req.body;
  db.run(`INSERT INTO plans (name, rate_limit, session_timeout, acct_interim_interval, message_on_reject) VALUES (?, ?, ?, ?, ?)`,
    [name, rate_limit, session_timeout, acct_interim_interval, message_on_reject],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.status(201).json({ success: true, message: 'Plan added', id: this.lastID });
    });
});

app.put('/api/plans/:id', (req, res) => {
  const { name, rate_limit, session_timeout, acct_interim_interval, message_on_reject } = req.body;
  const planId = req.params.id;
  db.run(`UPDATE plans SET name = ?, rate_limit = ?, session_timeout = ?, acct_interim_interval = ?, message_on_reject = ? WHERE id = ?`,
    [name, rate_limit, session_timeout, acct_interim_interval, message_on_reject, planId],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      res.json({ success: true, message: 'Plan updated', changes: this.changes });
    });
});

app.delete('/api/plans/:id', (req, res) => {
  db.run(`DELETE FROM plans WHERE id = ?`, [req.params.id], function (err) {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, message: 'Plan deleted', changes: this.changes });
  });
});

// Billing / Invoices
app.get('/api/invoices', (req, res) => {
  db.all(`SELECT i.id, i.invoice_number, i.amount, i.issue_date, i.due_date, i.status, i.paid_date, u.username
          FROM invoices i JOIN users u ON i.user_id = u.id ORDER BY i.issue_date DESC`, [], (err, rows) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true, data: rows });
  });
});

app.put('/api/invoices/:id/status', (req, res) => {
  const { status, paid_date } = req.body;
  const invoiceId = req.params.id;
  if (!['pending', 'paid', 'overdue', 'cancelled'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid invoice status' });
  }
  const actualPaidDate = status === 'paid' ? (paid_date || new Date().toISOString()) : null;

  db.run(`UPDATE invoices SET status = ?, paid_date = ? WHERE id = ?`,
    [status, actualPaidDate, invoiceId],
    function (err) {
      if (err) return res.status(500).json({ success: false, message: err.message });
      if (this.changes > 0 && status === 'paid') {
        // Trigger un-isolation check if invoice is marked paid
        db.get(`SELECT user_id FROM invoices WHERE id = ?`, [invoiceId], (err, row) => {
          if (row && row.user_id) {
            // This will be caught by the hourly cron job, but we can also trigger a manual check
            // For now, rely on cron.
          }
        });
      }
      res.json({ success: true, message: `Invoice ${invoiceId} status updated to ${status}`, changes: this.changes });
    });
});

// Settings
app.get('/api/settings/admin', (req, res) => {
  res.json({
    success: true,
    data: {
      username: ADMIN_USERNAME,
      // Never send password directly!
    }
  });
});

app.put('/api/settings/admin', (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (currentPassword !== ADMIN_PASSWORD) {
    return res.status(401).json({ success: false, message: 'Invalid current password' });
  }
  // For simplicity, we just log a message. In a real app, you'd update the .env file
  // or store in DB and reload config. Updating .env programmatically is complex and not recommended.
  // For this lightweight app, instruct user to update .env manually.
  console.log(`Admin password change requested. Please update ADMIN_PASSWORD in your .env file to '${newPassword}'.`);
  res.json({ success: true, message: 'Admin password update requested. Please update your .env file manually.' });
});

app.get('/api/settings/mikrotik', (req, res) => {
  res.json({
    success: true,
    data: {
      host: MIKROTIK_HOST,
      username: MIKROTIK_USERNAME,
      // password: MIKROTIK_PASSWORD // Don't send passwords
    }
  });
});

app.put('/api/settings/mikrotik', (req, res) => {
  // Same as admin password, advise manual .env update
  console.log(`MikroTik settings update requested. Please update MIKROTIK_HOST, MIKROTIK_USERNAME, MIKROTIK_PASSWORD in your .env file manually.`);
  res.json({ success: true, message: 'MikroTik settings update requested. Please update your .env file manually.' });
});

// WA Gateway settings (dummy endpoints, actual control is via whatsappGateway.js)
app.get('/api/settings/wagw', (req, res) => {
  res.json({
    success: true,
    message: 'WhatsApp Gateway settings are managed by whatsappGateway.js. Check its logs for status.'
  });
});

app.post('/api/settings/wagw/sendtest', async (req, res) => {
  const { number, message } = req.body;
  if (!number || !message) {
    return res.status(400).json({ success: false, message: 'Number and message are required for test.' });
  }
  try {
    await sendWhatsAppMessage(number, message);
    res.json({ success: true, message: 'Test message sent successfully (check whatsappGateway.js logs).' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to send test message.', error: error.message });
  }
});


db.serialize(() => { // Ensure sequential execution for initial data

  // Check and insert default plans and user
  db.serialize(() => { // Ensure sequential execution for initial data
    // Add 'isolir' plan if not exists
    db.run(`INSERT OR IGNORE INTO plans (name, rate_limit, session_timeout, acct_interim_interval, message_on_reject) VALUES (?, ?, ?, ?, ?)`,
      ['isolir', '0k/0k', 60, 60, 'Maaf, layanan Anda terisolasi karena pembayaran tertunda. Harap segera lunasi tagihan Anda.'],
      (err) => {
        if (err) console.error('Error inserting isolir plan:', err.message);
        else if (this.changes > 0) console.log('Default plan "isolir" (0k/0k, 1min session) created.');
      });

    // Check and insert default plan
    db.get("SELECT COUNT(*) AS count FROM plans WHERE name = 'default'", (err, row) => {
      if (err) {
        console.error('Error checking default plan count:', err.message);
        return;
      }
      if (row.count === 0) {
        db.run("INSERT INTO plans (name, rate_limit, session_timeout, acct_interim_interval) VALUES (?, ?, ?, ?)",
          ['default', '1M/1M', 86400, 300], // 1Mbps Upload/Download, 24-hour session timeout, 5-minute interim update
          (err) => {
            if (err) console.error('Error inserting default plan:', err.message);
            else console.log('Default plan "default" (1M/1M, 24h) created.');
          });
      } else {
        console.log('Default plan "default" already exists.');
      }
    });

    // Check and insert default user
    db.get("SELECT COUNT(*) AS count FROM users", (err, row) => {
      if (err) {
        console.error('Error checking user count:', err.message);
        return;
      }
      if (row.count === 0) {
        // Set an initial due date for testuser
        const initialDueDate = calculateNextDueDate(new Date().toISOString(), 30); // Due in 30 days
        db.run("INSERT INTO users (username, password, groupname, whatsapp_number, due_date) VALUES (?, ?, ?, ?, ?)",
          ['testuser', 'testpass', 'default', '6281234567890', initialDueDate], // Ganti dengan nomor WhatsApp Anda untuk testing!
          (err) => {
            if (err) {
              console.error('Error inserting default user:', err.message);
            } else {
              console.log(`Default user "testuser" with password "testpass" (group: default, due: ${initialDueDate}) created.`);
              console.log('You can manage users and plans by connecting to the SQLite database directly.');
            }
          });
      } else {
        console.log('Users already exist in the database. No default user created.');
      }
    });
  });

  // --- Start Cron Jobs ---
  console.log('--- Starting Billing Cron Jobs ---');

  // 1. Cronjob: Membuat invoice baru di h-14 duedate
  // Jalankan setiap hari pukul 00:30
  cron.schedule('30 0 * * *', () => {
    console.log('Running cron job: Generating H-14 invoices...');
    const today = new Date();
    const futureDate = new Date();
    futureDate.setDate(today.getDate() + 14); // 14 hari dari sekarang
    const targetDueDate = futureDate.toISOString().split('T')[0]; // YYYY-MM-DD

    db.all(`SELECT u.id, u.username, u.groupname, u.whatsapp_number, p.name as plan_name, p.rate_limit
            FROM users u JOIN plans p ON u.groupname = p.name
            WHERE u.due_date = ? AND u.is_isolated = 0`, [targetDueDate], (err, users) => {
      if (err) {
        console.error('Error fetching users for H-14 invoice:', err.message);
        return;
      }
      users.forEach(user => {
        // Cek apakah invoice sudah ada untuk due_date ini
        db.get(`SELECT * FROM invoices WHERE user_id = ? AND due_date = ?`, [user.id, targetDueDate], (err, existingInvoice) => {
          if (err) {
            console.error(`Error checking existing invoice for user ${user.username}:`, err.message);
            return;
          }
          if (!existingInvoice) {
            const invoiceAmount = 100000; // Contoh harga, harusnya dari plan atau konfig
            const invoiceNumber = `INV-${targetDueDate.replace(/-/g, '')}-${user.id}`;
            db.run(`INSERT INTO invoices (user_id, invoice_number, amount, due_date, status) VALUES (?, ?, ?, ?, ?)`,
              [user.id, invoiceNumber, invoiceAmount, targetDueDate, 'pending'], (err) => {
                if (err) console.error(`Error generating invoice for ${user.username}:`, err.message);
                else {
                  console.log(`Invoice ${invoiceNumber} generated for ${user.username} (Due: ${targetDueDate}).`);
                  sendWhatsAppMessage(user.whatsapp_number,
                    `Halo ${user.username}, invoice Anda #${invoiceNumber} sebesar Rp${invoiceAmount} untuk layanan internet sudah terbit. Jatuh tempo: ${targetDueDate}. Terima kasih.`
                  );
                }
              });
          }
        });
      });
    });
  }, { timezone: "Asia/Jakarta" }); // Sesuaikan timezone Anda

  // 2. Cronjob: Membuat reminder WA di h-7 duedate
  // Jalankan setiap hari pukul 08:00
  cron.schedule('0 8 * * *', () => {
    console.log('Running cron job: Sending H-7 WA reminders...');
    const today = new Date();
    const targetDate = new Date();
    targetDate.setDate(today.getDate() + 7); // 7 hari dari sekarang
    const targetDueDate = targetDate.toISOString().split('T')[0];

    db.all(`SELECT u.id, u.username, u.whatsapp_number, i.invoice_number, i.amount, i.due_date
            FROM users u JOIN invoices i ON u.id = i.user_id
            WHERE i.due_date = ? AND i.status = 'pending'`, [targetDueDate], (err, usersToRemind) => {
      if (err) {
        console.error('Error fetching users for H-7 reminder:', err.message);
        return;
      }
      usersToRemind.forEach(user => {
        sendWhatsAppMessage(user.whatsapp_number,
          `Reminder: Halo ${user.username}, tagihan Anda #${user.invoice_number} sebesar Rp${user.amount} akan jatuh tempo pada ${user.due_date}. Mohon segera lakukan pembayaran. Terima kasih.`
        );
      });
    });
  }, { timezone: "Asia/Jakarta" });

  // 3. Cronjob: Membuat jadwal isolir dengan nama profile "isolir" di h+5 duedate dan reminder WA nya
  // Jalankan setiap hari pukul 09:00
  cron.schedule('0 9 * * *', () => {
    console.log('Running cron job: Isolating H+5 overdue users...');
    const today = new Date();
    const targetDate = new Date();
    targetDate.setDate(today.getDate() - 5); // 5 hari yang lalu
    const overdueDueDate = targetDate.toISOString().split('T')[0];

    db.all(`SELECT u.id, u.username, u.groupname, u.whatsapp_number, i.invoice_number, i.amount, i.due_date
            FROM users u JOIN invoices i ON u.id = i.user_id
            WHERE i.due_date = ? AND i.status = 'pending' AND u.is_isolated = 0`, [overdueDueDate], (err, usersToIsolate) => {
      if (err) {
        console.error('Error fetching users for H+5 isolation:', err.message);
        return;
      }
      usersToIsolate.forEach(user => {
        // Update user's groupname to 'isolir' and set is_isolated flag
        db.run(`UPDATE users SET groupname = 'isolir', original_groupname = ?, is_isolated = 1 WHERE id = ?`,
          [user.groupname, user.id], (err) => {
            if (err) console.error(`Error isolating user ${user.username}:`, err.message);
            else {
              console.log(`User ${user.username} has been isolated (H+5 overdue).`);
              sendWhatsAppMessage(user.whatsapp_number,
                `PEMBERITAHUAN ISOLASI: Halo ${user.username}, layanan internet Anda telah diisolasi karena tagihan #${user.invoice_number} sebesar Rp${user.amount} telah melewati jatuh tempo pada ${user.due_date}. Mohon segera lunasi pembayaran untuk mengaktifkan kembali layanan Anda. Abaikan pesan ini jika sudah melakukan pembayaran.`
              );
              // Update invoice status to overdue
              db.run(`UPDATE invoices SET status = 'overdue' WHERE id = ?`, [user.id], (err) => { // Assuming invoice ID is user.id for simplicity here, needs correction if invoices table has its own IDs
                if (err) console.error(`Error updating invoice status to overdue for user ${user.username}:`, err.message);
              });
            }
          });
      });
    });
  }, { timezone: "Asia/Jakarta" });

  // 4. Cronjob: Membuat jadwal buka isolir dengan perpindahan paket sesuai paket terakhir sebelum terisolir
  // Ini akan dijalankan secara berkala untuk mengecek pembayaran yang sudah lunas
  // Dalam sistem nyata, ini akan dipicu langsung saat pembayaran diterima
  cron.schedule('0 * * * *', () => { // Setiap jam
    console.log('Running cron job: Checking for paid invoices and un-isolating users...');
    db.all(`SELECT u.id, u.username, u.groupname, u.whatsapp_number, u.original_groupname, i.status as invoice_status, i.amount
            FROM users u JOIN invoices i ON u.id = i.user_id
            WHERE u.is_isolated = 1 AND i.status = 'paid' AND i.due_date <= date('now')`, // Hanya un-isolasi jika invoice terakhir lunas
      (err, usersToUnisolate) => {
      if (err) {
        console.error('Error fetching users for un-isolation:', err.message);
        return;
      }
      usersToUnisolate.forEach(user => {
        // Cek apakah ada invoice lain yang belum lunas (untuk menghindari un-isolasi prematur jika ada beberapa tagihan)
        db.get(`SELECT COUNT(*) as pending_invoices FROM invoices WHERE user_id = ? AND status IN ('pending', 'overdue')`, [user.id], (err, row) => {
          if (err) {
            console.error(`Error checking pending invoices for user ${user.username}:`, err.message);
            return;
          }
          if (row.pending_invoices === 0) {
            // Restore original groupname and reset isolation status
            const newDueDate = calculateNextDueDate(user.due_date); // Calculate next month's due date
            db.run(`UPDATE users SET groupname = ?, original_groupname = NULL, is_isolated = 0, due_date = ? WHERE id = ?`,
              [user.original_groupname, newDueDate, user.id], (err) => {
                if (err) console.error(`Error un-isolating user ${user.username}:`, err.message);
                else {
                  console.log(`User ${user.username} un-isolated. Plan restored to ${user.original_groupname}. Next due: ${newDueDate}`);
                  sendWhatsAppMessage(user.whatsapp_number,
                    `Layanan internet Anda telah aktif kembali! Terima kasih atas pembayaran Anda. Anda sekarang kembali menggunakan paket ${user.original_groupname}. Tagihan berikutnya jatuh tempo pada ${newDueDate}.`
                  );
                }
              });
          } else {
            console.log(`User ${user.username} has paid an invoice but still has ${row.pending_invoices} pending invoices. Not un-isolating yet.`);
          }
        });
      });
    });
  }, { timezone: "Asia/Jakarta" });


  // Start WhatsApp Gateway after database initialization
  startWhatsAppGateway(); // Initialize Baileys connection

});

server.bind(RADIUS_PORT);
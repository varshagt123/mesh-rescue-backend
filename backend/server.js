require('dotenv').config({
  path: require('path').join(__dirname, '.env')
});

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: '*' }
});

app.set('io', io);
app.use(cors());
app.use(express.json({ limit: '100kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is missing from .env');
}

const activeNodes = new Map();

const ROLES = Object.freeze({
  ADMIN: 'ADMIN',
  RESPONDER: 'RESPONDER',
  FIELD_USER: 'FIELD_USER'
});

const MESSAGE_TYPES = [
  'CHAT',
  'SOS',
  'MEDICAL_REQUEST',
  'RESCUE_INSTRUCTION'
];

const MESSAGE_STATUSES = [
  'PENDING',
  'ACKNOWLEDGED',
  'RESOLVED'
];

function normalizeRole(role) {
  const value = String(role || '').toUpperCase();
  return value === 'RESCUE_TEAM' ? 'RESPONDER' : value;
}

function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    const role = normalizeRole(req.user?.role);

    if (!req.user || !allowedRoles.includes(role)) {
      return res.status(403).json({
        error: 'Access denied. Insufficient permissions.'
      });
    }

    next();
  };
}

// --------------------------------------------------
// DATABASE INITIALIZATION
// --------------------------------------------------

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100),
      username VARCHAR(50) UNIQUE NOT NULL,
      email VARCHAR(255) UNIQUE,
      phone VARCHAR(20),
      password VARCHAR(255) NOT NULL,
      role VARCHAR(30) DEFAULT 'FIELD_USER',
      status VARCHAR(20) DEFAULT 'APPROVED',
      organization VARCHAR(255),
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      sender VARCHAR(50) NOT NULL,
      recipient VARCHAR(50),
      content TEXT NOT NULL,
      message_type VARCHAR(50) DEFAULT 'CHAT',
      client_msg_id VARCHAR(100),
      is_mesh BOOLEAN DEFAULT FALSE,
      status VARCHAR(20) DEFAULT 'PENDING',
      timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION
    );

    CREATE TABLE IF NOT EXISTS devices (
      id SERIAL PRIMARY KEY,
      device_id VARCHAR(150) NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      connectivity_status VARCHAR(20) DEFAULT 'OFFLINE',
      sync_status VARCHAR(20) DEFAULT 'SYNCED',
      pending_messages INTEGER DEFAULT 0,
      last_seen TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Migrations for existing databases.
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS name VARCHAR(100),
      ADD COLUMN IF NOT EXISTS email VARCHAR(255),
      ADD COLUMN IF NOT EXISTS phone VARCHAR(20),
      ADD COLUMN IF NOT EXISTS password VARCHAR(255),
      ADD COLUMN IF NOT EXISTS role VARCHAR(30) DEFAULT 'FIELD_USER',
      ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'APPROVED',
      ADD COLUMN IF NOT EXISTS organization VARCHAR(255),
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

    ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS recipient VARCHAR(50),
      ADD COLUMN IF NOT EXISTS message_type VARCHAR(50) DEFAULT 'CHAT',
      ADD COLUMN IF NOT EXISTS client_msg_id VARCHAR(100),
      ADD COLUMN IF NOT EXISTS is_mesh BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

    ALTER TABLE devices
      ADD COLUMN IF NOT EXISTS device_id VARCHAR(150),
      ADD COLUMN IF NOT EXISTS user_id INTEGER,
      ADD COLUMN IF NOT EXISTS connectivity_status VARCHAR(20) DEFAULT 'OFFLINE',
      ADD COLUMN IF NOT EXISTS sync_status VARCHAR(20) DEFAULT 'SYNCED',
      ADD COLUMN IF NOT EXISTS pending_messages INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS last_seen TIMESTAMP,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

    CREATE UNIQUE INDEX IF NOT EXISTS devices_device_id_unique
      ON devices(device_id);

    CREATE TABLE IF NOT EXISTS device_keys (
      device_id VARCHAR(150) PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL,
      key_algorithm VARCHAR(50) DEFAULT 'ECDH-P256',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  console.log('Database tables verified/created successfully.');
}

// --------------------------------------------------
// JWT AUTHENTICATION
// --------------------------------------------------

function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      error: 'Access token required.'
    });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({
        error: 'Invalid or expired token.'
      });
    }

    req.user = {
      ...user,
      role: normalizeRole(user.role)
    };

    next();
  });
}

// --------------------------------------------------
// E2EE PUBLIC KEY ENDPOINTS
// --------------------------------------------------

// Register or update the authenticated device's public key.
// Private keys must NEVER be uploaded to this server.
app.post(
  '/api/keys/register',
  authenticateToken,
  async (req, res) => {
    try {
      const deviceId = req.body.device_id;
      const publicKey = req.body.public_key;

      if (
        typeof deviceId !== 'string' ||
        !deviceId.trim() ||
        typeof publicKey !== 'string' ||
        !publicKey.trim()
      ) {
        return res.status(400).json({
          error: 'Valid device_id and public_key are required.'
        });
      }

      if (
        deviceId.length > 150 ||
        publicKey.length > 2000
      ) {
        return res.status(400).json({
          error: 'Device ID or public key is too long.'
        });
      }

      const account = await pool.query(
        `SELECT id
         FROM users
         WHERE id = $1
           AND is_active = TRUE
           AND UPPER(COALESCE(status, 'APPROVED')) = 'APPROVED'`,
        [req.user.id]
      );

      if (account.rows.length === 0) {
        return res.status(403).json({
          error: 'Your account is not active or approved.'
        });
      }

      const result = await pool.query(
        `INSERT INTO device_keys
          (device_id, user_id, public_key, key_algorithm)
         VALUES ($1, $2, $3, 'ECDH-P256')
         ON CONFLICT (device_id)
         DO UPDATE SET
           public_key = EXCLUDED.public_key,
           updated_at = CURRENT_TIMESTAMP
         WHERE device_keys.user_id = EXCLUDED.user_id
         RETURNING device_id`,
        [
          deviceId.trim(),
          req.user.id,
          publicKey.trim()
        ]
      );

      if (result.rows.length === 0) {
        return res.status(409).json({
          error: 'This device ID is already registered to another account.'
        });
      }

      return res.json({
        success: true,
        message: 'Public encryption key registered.'
      });

    } catch (err) {
      console.error('Public key registration failed:', err.message);

      return res.status(500).json({
        error: 'Public key registration failed.'
      });
    }
  }
);

// Retrieve public keys belonging to an account.
// These are public keys only, never private keys.
app.get(
  '/api/keys/:username',
  authenticateToken,
  async (req, res) => {
    try {
      const username = String(req.params.username || '').trim();

      if (!username) {
        return res.status(400).json({
          error: 'Username is required.'
        });
      }

      const result = await pool.query(
        `SELECT
           dk.device_id,
           dk.public_key,
           dk.key_algorithm
         FROM device_keys dk
         INNER JOIN users u ON u.id = dk.user_id
         WHERE u.username = $1
           AND u.is_active = TRUE
           AND UPPER(COALESCE(u.status, 'APPROVED')) = 'APPROVED'
         ORDER BY dk.created_at ASC`,
        [username]
      );

      return res.json(result.rows);

    } catch (err) {
      console.error('Public key lookup failed:', err.message);

      return res.status(500).json({
        error: 'Could not retrieve public keys.'
      });
    }
  }
);

// --------------------------------------------------
// DEVICES API
// --------------------------------------------------

app.get(
  '/api/devices',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN, ROLES.RESPONDER),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          d.device_id,
          u.username,
          d.connectivity_status,
          d.sync_status,
          d.pending_messages,
          d.last_seen
        FROM devices d
        LEFT JOIN users u ON d.user_id = u.id
        ORDER BY d.created_at DESC
      `);

      res.json(result.rows);

    } catch (err) {
      console.error('Failed to fetch devices:', err);

      res.status(500).json({
        error: 'Failed to fetch devices.'
      });
    }
  }
);

// --------------------------------------------------
// FIELD USER REGISTRATION
// --------------------------------------------------

app.post('/api/register', async (req, res) => {
  const { name, username, email, phone, password } = req.body;

  try {
    if (!name || !username || !email || !phone || !password) {
      return res.status(400).json({
        error: 'All fields are required.'
      });
    }

    const cleanUsername = username.trim();

    if (
      cleanUsername.length < 4 ||
      cleanUsername.length > 20 ||
      !/^[a-zA-Z0-9_]+$/.test(cleanUsername)
    ) {
      return res.status(400).json({
        error: 'Username must be 4-20 characters and contain only letters, numbers or underscores.'
      });
    }

    if (
      password.length < 8 ||
      password.length > 20 ||
      !/[A-Z]/.test(password) ||
      !/[a-z]/.test(password) ||
      !/[0-9]/.test(password) ||
      !/[^A-Za-z0-9]/.test(password) ||
      /\s/.test(password)
    ) {
      return res.status(400).json({
        error: 'Password must contain uppercase, lowercase, number, special character, and no spaces.'
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `INSERT INTO users
        (name, username, email, phone, password, role, status, is_active)
       VALUES ($1, $2, $3, $4, $5, 'FIELD_USER', 'APPROVED', TRUE)
       RETURNING id, name, username, email, phone, role, status`,
      [
        name.trim(),
        cleanUsername,
        email.trim().toLowerCase(),
        phone.trim(),
        hashedPassword
      ]
    );

    const newUser = result.rows[0];

    const token = jwt.sign(
      {
        id: newUser.id,
        username: newUser.username,
        role: newUser.role
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(201).json({
      message: 'Field User registered successfully.',
      token,
      user: newUser
    });

  } catch (err) {
    console.error('Registration error:', err.message);

    if (err.code === '23505') {
      return res.status(409).json({
        error: 'Username or email already exists.'
      });
    }

    return res.status(500).json({
      error: 'Registration failed. Please try again.'
    });
  }
});

// --------------------------------------------------
// LOGIN
// --------------------------------------------------

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;

  try {
    if (!username || !password) {
      return res.status(400).json({
        error: 'Username and password are required.'
      });
    }

    const result = await pool.query(
      'SELECT * FROM users WHERE username = $1',
      [username.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        error: 'Invalid username or password.'
      });
    }

    const user = result.rows[0];

    const match = await bcrypt.compare(
      password,
      user.password
    );

    if (!match) {
      return res.status(401).json({
        error: 'Invalid username or password.'
      });
    }

    const role = normalizeRole(user.role);
    const status = String(user.status || 'APPROVED').toUpperCase();

    if (role === ROLES.RESPONDER && status === 'PENDING') {
      return res.status(403).json({
        error: 'Your Responder account is waiting for Admin approval.'
      });
    }

    if (role === ROLES.RESPONDER && status === 'REJECTED') {
      return res.status(403).json({
        error: 'Your Responder access request was rejected. Contact Admin.'
      });
    }

    if (role === ROLES.RESPONDER && status !== 'APPROVED') {
      return res.status(403).json({
        error: 'Your Responder account is not approved.'
      });
    }

    if (user.is_active === false) {
      return res.status(403).json({
        error: 'Your account has been deactivated. Contact Admin.'
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        role
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.json({
      message: 'Login successful.',
      token,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        phone: user.phone,
        role,
        status
      }
    });

  } catch (err) {
    console.error('Login error:', err.message);

    return res.status(500).json({
      error: 'Server error during login.'
    });
  }
});

// --------------------------------------------------
// RESPONDER ACCESS REQUEST
// --------------------------------------------------

app.post('/api/responder/request', async (req, res) => {
  const {
    name,
    username,
    email,
    phone,
    password,
    organization
  } = req.body;

  try {
    if (
      !name ||
      !username ||
      !email ||
      !phone ||
      !password ||
      !organization
    ) {
      return res.status(400).json({
        error: 'All fields are required.'
      });
    }

    const cleanUsername = username.trim();

    if (
      cleanUsername.length < 4 ||
      cleanUsername.length > 20 ||
      !/^[a-zA-Z0-9_]+$/.test(cleanUsername)
    ) {
      return res.status(400).json({
        error: 'Username must be 4-20 characters and contain only letters, numbers or underscores.'
      });
    }

    if (
      password.length < 8 ||
      password.length > 20 ||
      !/[A-Z]/.test(password) ||
      !/[a-z]/.test(password) ||
      !/[0-9]/.test(password) ||
      !/[^A-Za-z0-9]/.test(password) ||
      /\s/.test(password)
    ) {
      return res.status(400).json({
        error: 'Password must contain uppercase, lowercase, number and special character, with no spaces.'
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await pool.query(
      `INSERT INTO users
        (name, username, email, phone, password, role, status, is_active, organization)
       VALUES ($1, $2, $3, $4, $5, 'RESPONDER', 'PENDING', FALSE, $6)`,
      [
        name.trim(),
        cleanUsername,
        email.trim().toLowerCase(),
        phone.trim(),
        hashedPassword,
        organization.trim()
      ]
    );

    return res.status(201).json({
      message: 'Responder access request submitted. Please wait for Admin approval.'
    });

  } catch (err) {
    console.error('Responder request error:', err.message);

    if (err.code === '23505') {
      return res.status(409).json({
        error: 'Username or email already exists.'
      });
    }

    return res.status(500).json({
      error: 'Could not submit Responder request.'
    });
  }
});

// --------------------------------------------------
// ADMIN: RESPONDER REQUESTS
// --------------------------------------------------

app.get(
  '/api/responder/requests',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT id, name, username, email, phone, organization, created_at
         FROM users
         WHERE UPPER(role) = 'RESPONDER'
           AND UPPER(status) = 'PENDING'
         ORDER BY created_at ASC`
      );

      res.json(result.rows);

    } catch (err) {
      console.error('Responder requests error:', err.message);

      res.status(500).json({
        error: 'Could not load responder requests.'
      });
    }
  }
);

// --------------------------------------------------
// ADMIN: APPROVE RESPONDER
// --------------------------------------------------

app.put(
  '/api/responder/approve/:id',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const result = await pool.query(
        `UPDATE users
         SET status = 'APPROVED',
             is_active = TRUE
         WHERE id = $1
           AND UPPER(role) = 'RESPONDER'
           AND UPPER(status) = 'PENDING'
         RETURNING id, username, role, status, is_active`,
        [req.params.id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: 'Pending Responder request not found.'
        });
      }

      res.json({
        message: 'Responder approved successfully.',
        user: result.rows[0]
      });

    } catch (err) {
      console.error('Responder approval error:', err.message);

      res.status(500).json({
        error: 'Could not approve Responder.'
      });
    }
  }
);

// --------------------------------------------------
// ADMIN: REJECT RESPONDER
// --------------------------------------------------

app.put(
  '/api/responder/reject/:id',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const result = await pool.query(
        `UPDATE users
         SET status = 'REJECTED',
             is_active = FALSE
         WHERE id = $1
           AND UPPER(role) = 'RESPONDER'
           AND UPPER(status) = 'PENDING'
         RETURNING id, username, role, status`,
        [req.params.id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: 'Pending Responder request not found.'
        });
      }

      res.json({
        message: 'Responder request rejected.',
        user: result.rows[0]
      });

    } catch (err) {
      console.error('Responder rejection error:', err.message);

      res.status(500).json({
        error: 'Could not reject Responder.'
      });
    }
  }
);

// --------------------------------------------------
// MESSAGE HISTORY
// --------------------------------------------------

app.get(
  '/api/messages',
  authenticateToken,
  async (req, res) => {
    try {
      const username = req.user.username;

      const result = await pool.query(
        `SELECT *
         FROM messages
         WHERE recipient = 'rescue_room'
            OR sender = $1
            OR recipient = $1
         ORDER BY timestamp ASC
         LIMIT 100`,
        [username]
      );

      res.json(result.rows);

    } catch (err) {
      console.error('Failed to fetch messages:', err.message);

      res.status(500).json({
        error: 'Failed to fetch messages.'
      });
    }
  }
);

// --------------------------------------------------
// ADMIN: USER MANAGEMENT
// --------------------------------------------------

app.get(
  '/api/users',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           id,
           name,
           username,
           email,
           phone,
           role,
           status,
           is_active,
           organization,
           created_at
         FROM users
         ORDER BY id DESC`
      );

      res.json(result.rows);

    } catch (err) {
      console.error('Failed to fetch users:', err.message);

      res.status(500).json({
        error: 'Failed to fetch users.'
      });
    }
  }
);

// --------------------------------------------------
// ADMIN: ACTIVATE / DEACTIVATE USER
// --------------------------------------------------

app.patch(
  '/api/users/:id/status',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const userId = Number(req.params.id);
      const { is_active } = req.body;

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({
          error: 'Invalid user ID.'
        });
      }

      if (typeof is_active !== 'boolean') {
        return res.status(400).json({
          error: 'is_active must be true or false.'
        });
      }

      const userResult = await pool.query(
        'SELECT id, role, status FROM users WHERE id = $1',
        [userId]
      );

      if (userResult.rows.length === 0) {
        return res.status(404).json({
          error: 'User not found.'
        });
      }

      const target = userResult.rows[0];

      if (normalizeRole(target.role) === ROLES.ADMIN) {
        return res.status(403).json({
          error: 'Admin accounts cannot be deactivated.'
        });
      }

      if (
        is_active &&
        normalizeRole(target.role) === ROLES.RESPONDER &&
        String(target.status).toUpperCase() !== 'APPROVED'
      ) {
        return res.status(400).json({
          error: 'Only approved Responders can be activated.'
        });
      }

      const result = await pool.query(
        `UPDATE users
         SET is_active = $1
         WHERE id = $2
         RETURNING id, username, role, status, is_active`,
        [is_active, userId]
      );

      res.json({
        message: is_active
          ? 'User activated successfully.'
          : 'User deactivated successfully.',
        user: result.rows[0]
      });

    } catch (err) {
      console.error('User activation update failed:', err.message);

      res.status(500).json({
        error: 'Failed to update user status.'
      });
    }
  }
);

// --------------------------------------------------
// CONTACTS
// --------------------------------------------------

app.get(
  '/api/contacts',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN, ROLES.RESPONDER),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT username, name, role
         FROM users
         WHERE UPPER(role) = 'FIELD_USER'
           AND is_active = TRUE
           AND UPPER(COALESCE(status, 'APPROVED')) = 'APPROVED'
         ORDER BY name ASC`
      );

      res.json(result.rows);

    } catch (err) {
      console.error('Failed to fetch contacts:', err.message);

      res.status(500).json({
        error: 'Failed to fetch contacts.'
      });
    }
  }
);

// --------------------------------------------------
// ADMIN: DELETE USER
// --------------------------------------------------

app.delete(
  '/api/users/:id',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN),
  async (req, res) => {
    try {
      const userId = Number(req.params.id);

      if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({
          error: 'Invalid user ID.'
        });
      }

      const user = await pool.query(
        'SELECT id, role FROM users WHERE id = $1',
        [userId]
      );

      if (user.rows.length === 0) {
        return res.status(404).json({
          error: 'User not found.'
        });
      }

      if (normalizeRole(user.rows[0].role) === ROLES.ADMIN) {
        return res.status(403).json({
          error: 'Admin accounts cannot be deleted.'
        });
      }

      await pool.query(
        'DELETE FROM users WHERE id = $1',
        [userId]
      );

      res.json({
        message: 'User deleted successfully.'
      });

    } catch (err) {
      console.error('Delete user error:', err.message);

      res.status(500).json({
        error: 'Failed to delete user.'
      });
    }
  }
);

// --------------------------------------------------
// DASHBOARD STATISTICS
// --------------------------------------------------

app.get(
  '/api/stats',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN, ROLES.RESPONDER),
  async (req, res) => {
    try {
      // Do not inspect message content here.
      // Encrypted message bodies cannot be searched for SOS text.
      const result = await pool.query(`
        SELECT
          COUNT(*) FILTER (
            WHERE UPPER(message_type) IN ('SOS', 'MEDICAL_REQUEST')
              OR is_mesh = TRUE
          )::int AS "totalSOS",

          COUNT(*) FILTER (
            WHERE (
              UPPER(message_type) IN ('SOS', 'MEDICAL_REQUEST')
              OR is_mesh = TRUE
            )
            AND UPPER(COALESCE(status, 'PENDING')) = 'PENDING'
          )::int AS pending,

          COUNT(*) FILTER (
            WHERE (
              UPPER(message_type) IN ('SOS', 'MEDICAL_REQUEST')
              OR is_mesh = TRUE
            )
            AND UPPER(COALESCE(status, 'PENDING')) = 'ACKNOWLEDGED'
          )::int AS acknowledged,

          COUNT(*) FILTER (
            WHERE (
              UPPER(message_type) IN ('SOS', 'MEDICAL_REQUEST')
              OR is_mesh = TRUE
            )
            AND UPPER(COALESCE(status, 'PENDING')) = 'RESOLVED'
          )::int AS resolved,

          (
            SELECT COUNT(*)::int
            FROM users
            WHERE is_active = TRUE
          ) AS "totalUsers"

        FROM messages;
      `);

      res.json(result.rows[0]);

    } catch (err) {
      console.error('Dashboard statistics error:', err.message);

      res.status(500).json({
        error: 'Failed to fetch dashboard statistics.'
      });
    }
  }
);

// --------------------------------------------------
// REPORTS
// --------------------------------------------------

app.get(
  '/api/reports',
  authenticateToken,
  async (req, res) => {
    try {
      res.json({
        byLocation: [],
        message: 'Location data is not available yet.'
      });

    } catch (err) {
      console.error('Reports error:', err.message);

      res.status(500).json({
        error: 'Failed to fetch reports.'
      });
    }
  }
);

// --------------------------------------------------
// SOS MESSAGES
// --------------------------------------------------

app.get(
  '/api/messages/sos',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN, ROLES.RESPONDER),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT *
         FROM messages
         WHERE UPPER(message_type) IN ('SOS', 'MEDICAL_REQUEST')
            OR is_mesh = TRUE
         ORDER BY timestamp DESC`
      );

      res.json(result.rows);

    } catch (err) {
      console.error('Failed to fetch SOS alerts:', err.message);

      res.status(500).json({
        error: 'Failed to fetch SOS alerts.'
      });
    }
  }
);

// --------------------------------------------------
// UPDATE SOS STATUS
// --------------------------------------------------

app.patch(
  '/api/messages/sos/:id/status',
  authenticateToken,
  authorizeRoles(ROLES.ADMIN, ROLES.RESPONDER),
  async (req, res) => {
    try {
      const { status } = req.body;
      const id = Number(req.params.id);

      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
          error: 'Invalid message ID.'
        });
      }

      if (!MESSAGE_STATUSES.includes(status)) {
        return res.status(400).json({
          error: 'Invalid status.'
        });
      }

      const result = await pool.query(
        `UPDATE messages
         SET status = $1
         WHERE id = $2
         RETURNING *`,
        [status, id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error: 'SOS alert not found.'
        });
      }

      const updatedMessage = result.rows[0];

      io.emit('alert_status_updated', updatedMessage);

      res.json(updatedMessage);

    } catch (err) {
      console.error('Failed to update SOS status:', err.message);

      res.status(500).json({
        error: 'Failed to update SOS status.'
      });
    }
  }
);

// --------------------------------------------------
// MESSAGE VALIDATION AND STORAGE HELPERS
// --------------------------------------------------

async function validateMessageRecipient(sender, role, recipient) {
  if (role === ROLES.FIELD_USER && recipient !== 'rescue_room') {
    return {
      valid: false,
      error: 'Field users can only send to the rescue team.'
    };
  }

  if (recipient === 'rescue_room') {
    return { valid: true };
  }

  if (![ROLES.ADMIN, ROLES.RESPONDER].includes(role)) {
    return {
      valid: false,
      error: 'Not authorized to send direct messages.'
    };
  }

  if (recipient === sender) {
    return {
      valid: false,
      error: 'You cannot message yourself.'
    };
  }

  const result = await pool.query(
    `SELECT username
     FROM users
     WHERE username = $1
       AND UPPER(role) = 'FIELD_USER'
       AND is_active = TRUE
       AND UPPER(COALESCE(status, 'APPROVED')) = 'APPROVED'`,
    [recipient]
  );

  if (result.rows.length === 0) {
    return {
      valid: false,
      error: 'Recipient not found or inactive.'
    };
  }

  return { valid: true };
}

function validateCoordinates(latitudeValue, longitudeValue) {
  const latitude =
    latitudeValue == null ? null : Number(latitudeValue);

  const longitude =
    longitudeValue == null ? null : Number(longitudeValue);

  if (
    (latitude !== null &&
      (!Number.isFinite(latitude) ||
       latitude < -90 ||
       latitude > 90)) ||
    (longitude !== null &&
      (!Number.isFinite(longitude) ||
       longitude < -180 ||
       longitude > 180))
  ) {
    return {
      valid: false,
      error: 'Invalid GPS coordinates.'
    };
  }

  return {
    valid: true,
    latitude,
    longitude
  };
}


function broadcastMessage(message) {
  if (message.recipient === 'rescue_room') {
    // Broadcast rescue-room messages to every connected user.
    io.to('all_users').emit('receive_message', message);
  } else {
    // Send private messages to the intended recipient.
    io.to(message.recipient).emit('receive_message', message);

    // Also notify connected rescue staff.
    io.to('rescue_room').emit('receive_message', message);
  }
}


async function saveMessage({
  sender,
  recipient,
  content,
  messageType,
  clientMsgId,
  isMesh,
  latitude,
  longitude
}) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const normalizedClientMsgId = clientMsgId
      ? String(clientMsgId).trim()
      : null;

    // Serialize retries of the same sender/message ID.
    if (normalizedClientMsgId) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${sender}:${normalizedClientMsgId}`]
      );

      const existing = await client.query(
        `SELECT * FROM messages
         WHERE sender = $1 AND client_msg_id = $2
         LIMIT 1`,
        [sender, normalizedClientMsgId]
      );

      if (existing.rows.length > 0) {
        await client.query('COMMIT');
        return existing.rows[0];
      }
    }

    const result = await client.query(
      `INSERT INTO messages
        (sender, recipient, content, message_type, client_msg_id,
         is_mesh, latitude, longitude)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        sender,
        recipient,
        content,
        messageType,
        normalizedClientMsgId,
        isMesh === true,
        latitude,
        longitude
      ]
    );

    await client.query('COMMIT');
    return result.rows[0];

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;

  } finally {
    client.release();
  }
}


// --------------------------------------------------
// SOCKET.IO AUTHENTICATION
// --------------------------------------------------

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;

  if (!token) {
    return next(new Error('Authentication token required'));
  }

  jwt.verify(token, JWT_SECRET, (err, decodedUser) => {
    if (err) {
      return next(new Error('Invalid or expired token'));
    }

    socket.user = {
      ...decodedUser,
      role: normalizeRole(decodedUser.role)
    };

    next();
  });
});

// --------------------------------------------------
// SOCKET.IO CONNECTION
// --------------------------------------------------

io.on('connection', (socket) => {
  const user = socket.user;
  const role = normalizeRole(user?.role);

  console.log('SOCKET CONNECTED:', socket.id);
  console.log('SOCKET USER:', user?.username);

  if (
    !user?.username ||
    ![ROLES.ADMIN, ROLES.RESPONDER, ROLES.FIELD_USER].includes(role)
  ) {
    socket.disconnect(true);
    return;
  }

socket.username = user.username;
socket.role = role;

// All authenticated users join the general broadcast room.
socket.join('all_users');

// Rescue staff also join the rescue team room.
if ([ROLES.ADMIN, ROLES.RESPONDER].includes(role)) {
  socket.join('rescue_room');
}

// Each user joins their own private room.
socket.join(user.username);

  // Each user joins their own private room.
  socket.join(user.username);

  // ------------------------------------------------
  // REGISTER DEVICE
  // ------------------------------------------------

  socket.on('register_node', async (payload = {}) => {
    try {
      const deviceId = String(
        payload.device_id || payload.deviceId || ''
      ).trim();

      if (!deviceId || deviceId.length > 150) {
        socket.emit('register_node_result', {
          success: false,
          error: 'A valid device_id is required.'
        });

        return;
      }

      await pool.query(
        `INSERT INTO devices
          (device_id, user_id, connectivity_status, sync_status,
           pending_messages, last_seen)
         VALUES ($1, $2, 'ONLINE', 'SYNCED', 0, CURRENT_TIMESTAMP)
         ON CONFLICT (device_id)
         DO UPDATE SET
           user_id = EXCLUDED.user_id,
           connectivity_status = 'ONLINE',
           last_seen = CURRENT_TIMESTAMP`,
        [deviceId, user.id]
      );

      socket.deviceId = deviceId;

      activeNodes.set(user.username, socket.id);

     await socket.join(user.username);

// Ensure every registered Android device receives general broadcasts.
await socket.join('all_users');

if ([ROLES.ADMIN, ROLES.RESPONDER].includes(role)) {
  await socket.join('rescue_room');
}
      io.to('rescue_room').emit(
        'update_active_nodes',
        Array.from(activeNodes.keys())
      );

      socket.emit('register_node_result', {
        success: true,
        device_id: deviceId
      });

      console.log(
        `Device ${deviceId} registered for ${user.username}`
      );

    } catch (err) {
      console.error('Device registration failed:', err.message);

      socket.emit('register_node_result', {
        success: false,
        error: 'Device registration failed.'
      });
    }
  });

  // ------------------------------------------------
  // SEND LIVE MESSAGE
  // ------------------------------------------------

  socket.on('send_message', async (data = {}, acknowledge) => {
    const reply = (result) => {
      if (typeof acknowledge === 'function') {
        acknowledge(result);
      }
    };

    try {
      const sender = user.username;

      // The server treats content as opaque data.
      // E2EE clients should send ciphertext here.
      const content =
        typeof data.content === 'string'
          ? data.content.trim()
          : '';

      const recipient = String(
        data.recipient || 'rescue_room'
      ).trim();

      const messageType = String(
        data.message_type || 'CHAT'
      ).toUpperCase();

      if (!content) {
        return reply({
          success: false,
          error: 'Message cannot be empty.'
        });
      }

      if (content.length > 90000) {
        return reply({
          success: false,
          error: 'Message is too large.'
        });
      }

      if (!MESSAGE_TYPES.includes(messageType)) {
        return reply({
          success: false,
          error: 'Invalid message type.'
        });
      }

      if (
        ['SOS', 'MEDICAL_REQUEST'].includes(messageType) &&
        role !== ROLES.FIELD_USER
      ) {
        return reply({
          success: false,
          error: 'Not authorized to send SOS.'
        });
      }

      if (
        messageType === 'RESCUE_INSTRUCTION' &&
        ![ROLES.ADMIN, ROLES.RESPONDER].includes(role)
      ) {
        return reply({
          success: false,
          error: 'Not authorized to send rescue instructions.'
        });
      }

      const recipientCheck = await validateMessageRecipient(
        sender,
        role,
        recipient
      );

      if (!recipientCheck.valid) {
        return reply({
          success: false,
          error: recipientCheck.error
        });
      }

      const coordinates = validateCoordinates(
        data.latitude,
        data.longitude
      );

      if (!coordinates.valid) {
        return reply({
          success: false,
          error: coordinates.error
        });
      }

      const message = await saveMessage({
        sender,
        recipient,
        content,
        messageType,
        clientMsgId: data.client_msg_id,
        isMesh: data.is_mesh,
        latitude: coordinates.latitude,
        longitude: coordinates.longitude
      });

      broadcastMessage(message);

      reply({
        success: true,
        serverReceived: true,
        id: message.id,
        client_msg_id: message.client_msg_id
      });

      console.log(
        `Message saved from ${sender}: ${message.id}`
      );

    } catch (err) {
      console.error('Failed to save/broadcast message:', err.message);

      reply({
        success: false,
        error: 'Server could not save the message.'
      });
    }
  });

  // ------------------------------------------------
  // OFFLINE MESSAGE SYNCHRONIZATION
  // ------------------------------------------------

  socket.on(
    'sync_offline_messages',
    async (offlineQueue = [], acknowledge) => {
      const reply = (result) => {
        if (typeof acknowledge === 'function') {
          acknowledge(result);
        }
      };

      try {
        if (!Array.isArray(offlineQueue)) {
          return reply({
            success: false,
            error: 'Offline queue must be an array.'
          });
        }

        if (offlineQueue.length > 200) {
          return reply({
            success: false,
            error: 'Offline queue is too large.'
          });
        }

let synced = 0;
let skipped = 0;
const acceptedClientMsgIds = [];

        for (const msg of offlineQueue) {
          console.log(
  'OFFLINE MESSAGE RECEIVED:',
  JSON.stringify({
    client_msg_id: msg?.client_msg_id,
    content: msg?.content?.substring(0, 30)
  })
);
          try {
            const content =
              typeof msg?.content === 'string'
                ? msg.content.trim()
                : '';

            const recipient = String(
              msg?.recipient || 'rescue_room'
            ).trim();

            const messageType = String(
              msg?.message_type || 'CHAT'
            ).toUpperCase();

            if (
              !content ||
              content.length > 90000 ||
              !MESSAGE_TYPES.includes(messageType)
            ) {
              skipped++;
              continue;
            }

            if (
              ['SOS', 'MEDICAL_REQUEST'].includes(messageType) &&
              role !== ROLES.FIELD_USER
            ) {
              skipped++;
              continue;
            }

            if (
              messageType === 'RESCUE_INSTRUCTION' &&
              ![ROLES.ADMIN, ROLES.RESPONDER].includes(role)
            ) {
              skipped++;
              continue;
            }

            const recipientCheck = await validateMessageRecipient(
              user.username,
              role,
              recipient
            );

           if (!recipientCheck.valid) {
  console.log(
    `OFFLINE MESSAGE SKIPPED: sender=${user.username}, recipient=${recipient}, reason=${recipientCheck.error}`
  );
  skipped++;
  continue;
}

            const coordinates = validateCoordinates(
              msg.latitude,
              msg.longitude
            );

            if (!coordinates.valid) {
              skipped++;
              continue;
            }

            const message = await saveMessage({
              sender: user.username,
              recipient,
              content,
              messageType,
              clientMsgId: msg.client_msg_id,
              isMesh: true,
              latitude: coordinates.latitude,
              longitude: coordinates.longitude
            });

           broadcastMessage(message);

synced++;

const acceptedId = String(msg.client_msg_id || '').trim();

if (acceptedId) {
  acceptedClientMsgIds.push(acceptedId);
}

          } catch (messageError) {
            skipped++;

            console.error(
              'Error syncing one offline message:',
              messageError.message
            );
          }
        }

       reply({
  success: true,
  synced,
  skipped,
  accepted_client_msg_ids: acceptedClientMsgIds
});

        console.log(
          `Offline sync for ${user.username}: ${synced} synced, ${skipped} skipped`
        );

      } catch (err) {
        console.error('Offline sync failed:', err.message);

        reply({
          success: false,
          error: 'Offline message sync failed.'
        });
      }
    }
  );

  // ------------------------------------------------
  // DISCONNECT
  // ------------------------------------------------

  socket.on('disconnect', async () => {
    console.log(`User disconnected: ${user.username}`);

    try {
      if (socket.deviceId) {
        await pool.query(
          `UPDATE devices
           SET connectivity_status = 'OFFLINE',
               last_seen = CURRENT_TIMESTAMP
           WHERE device_id = $1
             AND user_id = $2`,
          [socket.deviceId, user.id]
        );
      }

      if (activeNodes.get(user.username) === socket.id) {
        activeNodes.delete(user.username);

        io.to('rescue_room').emit(
          'update_active_nodes',
          Array.from(activeNodes.keys())
        );
      }

    } catch (err) {
      console.error('Disconnect update failed:', err.message);
    }
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

const PORT = process.env.PORT || 5000;

async function startServer() {
  try {
    await initDB();

    server.listen(PORT, '0.0.0.0', () => {
      console.log(
        `Mesh Messenger Backend running on port ${PORT}`
      );
    });

  } catch (err) {
    console.error(
      'Backend startup failed because database initialization did not complete:',
      err
    );

    process.exit(1);
  }
}

startServer();
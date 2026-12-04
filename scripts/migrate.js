'use strict';

require('../config');
const { randomUUID } = require('crypto');
const { pool, migrate } = require('../db');
const { hashPassword } = require('../auth');

async function main() {
  await migrate();
  const ownerEmail = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  const ownerPassword = String(process.env.OWNER_PASSWORD || '');
  const { rows } = await pool.query("SELECT id FROM users WHERE role = 'owner' LIMIT 1");

  if (!rows.length) {
    if (!ownerEmail || ownerPassword.length < 14) {
      throw new Error('First setup requires OWNER_EMAIL and an OWNER_PASSWORD of at least 14 characters.');
    }
    await pool.query(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES ($1, $2, $3, 'owner')
       ON CONFLICT (email) DO NOTHING`,
      [randomUUID(), ownerEmail, hashPassword(ownerPassword)]
    );
    const owner = await pool.query('SELECT role FROM users WHERE email = $1', [ownerEmail]);
    if (owner.rows[0]?.role !== 'owner') {
      throw new Error('OWNER_EMAIL is already assigned to a non-owner account.');
    }
    console.log('Created the initial owner account: ' + ownerEmail);
  } else {
    console.log('Database schema is current; owner account already exists.');
  }
}

main()
  .catch(error => {
    console.error('Migration failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

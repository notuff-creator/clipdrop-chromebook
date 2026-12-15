'use strict';

const fs = require('fs/promises');
const path = require('path');
const { Pool } = require('pg');

let pool = null;
let schemaReady = false;
let schemaPromise = null;

function getPool() {
  const connectionString = String(process.env.DATABASE_URL || '').trim();
  if (!connectionString) return null;
  if (!pool) {
    pool = new Pool({
      connectionString,
      ssl: process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      application_name: 'viceclips'
    });
    pool.on('error', error => {
      console.error('[database] idle PostgreSQL client error:', error.message);
    });
  }
  return pool;
}

async function ensureSchema() {
  const connection = getPool();
  if (!connection) throw new Error('DATABASE_URL is not configured.');
  if (schemaReady) return;
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const sql = await fs.readFile(path.join(__dirname, 'database', 'schema.sql'), 'utf8');
      await connection.query(sql);
      schemaReady = true;
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  await schemaPromise;
}

async function closePool() {
  if (!pool) return;
  const current = pool;
  pool = null;
  schemaReady = false;
  schemaPromise = null;
  await current.end();
}

module.exports = { getPool, ensureSchema, closePool };

'use strict';

require('../config');
const { randomUUID } = require('crypto');
const story = require('../stories/dead-weight.json');
const { pool } = require('../db');

async function main() {
  const ownerResult = await pool.query("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
  if (!ownerResult.rows.length) throw new Error('Run npm run migrate before seeding stories.');
  const existing = await pool.query("SELECT id FROM stories WHERE slug = 'dead-weight'");
  if (existing.rows.length) {
    console.log('Dead Weight already exists; existing story versions were left unchanged.');
    return;
  }

  const storyId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO stories(id, slug, owner_id, status, current_version, draft_definition)
       VALUES ($1, 'dead-weight', $2, 'published', 1, $3::jsonb)`,
      [storyId, ownerResult.rows[0].id, JSON.stringify(story)]
    );
    await client.query(
      'INSERT INTO story_versions(story_id, version, definition) VALUES ($1, 1, $2::jsonb)',
      [storyId, JSON.stringify(story)]
    );
    await client.query('COMMIT');
    console.log('Published Dead Weight story version 1.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

main()
  .catch(error => {
    console.error('Story seed failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

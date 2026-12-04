'use strict';

require('../config');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { hashPassword, hashToken, randomToken } = require('../auth');
const { normalize } = require('../domain');

const sourcePath = path.join(__dirname, '..', 'data.json');
const SOURCE_KEY = 'legacy-data-json-v1';

function timestamp(value) {
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function oldMembers(team, oldId) {
  if (team.members && typeof team.members === 'object' && !Array.isArray(team.members)) {
    return Object.values(team.members).filter(member => member && member.name).map(member => ({
      name: String(member.name).slice(0, 80),
      role: String(member.role || 'Existing player').slice(0, 60),
      last: timestamp(member.last)
    }));
  }
  const roles = Array.isArray(team.roles) ? team.roles.filter(Boolean) : [];
  return [{
    name: roles.join(', ').slice(0, 80) || 'Imported player',
    role: 'Existing team',
    last: timestamp(team.last)
  }];
}

async function main() {
  if (!fs.existsSync(sourcePath)) throw new Error('data.json was not found; no legacy data was imported.');
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const saved = JSON.parse(raw);
  const oldTeams = saved && saved.teams && typeof saved.teams === 'object'
    ? saved.teams
    : saved;
  if (!oldTeams || typeof oldTeams !== 'object' || Array.isArray(oldTeams)) {
    throw new Error('data.json does not contain a valid legacy team object.');
  }

  const alreadyImported = await pool.query('SELECT source_key FROM legacy_imports WHERE source_key = $1', [SOURCE_KEY]);
  if (alreadyImported.rows.length) {
    console.log('Legacy data was already imported; the source file was not changed.');
    return;
  }
  const ownerResult = await pool.query("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
  if (!ownerResult.rows.length) throw new Error('Run npm run migrate before importing legacy data.');
  const storyResult = await pool.query(
    `SELECT id, current_version FROM stories
      WHERE slug = 'dead-weight' AND status = 'published'`
  );
  if (!storyResult.rows.length) throw new Error('Run npm run seed:story before importing legacy data.');
  const sourceHash = crypto.createHash('sha256').update(raw).digest('hex');
  const orgId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO organizations(id, name, created_by) VALUES ($1, $2, $3)',
      [orgId, 'Imported Dead Weight history', ownerResult.rows[0].id]
    );
    await client.query(
      `INSERT INTO game_sessions(
         id, organization_id, story_id, story_version, facilitator_id, company_name,
         join_code_hash, access_code_hash, status, started_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ended', $9)`,
      [
        sessionId,
        orgId,
        storyResult.rows[0].id,
        storyResult.rows[0].current_version,
        ownerResult.rows[0].id,
        'Imported legacy event',
        hashToken(randomToken()),
        hashPassword(randomToken()),
        Object.values(oldTeams).reduce((earliest, team) => {
          const first = timestamp(team?.first);
          return first && (!earliest || first < earliest) ? first : earliest;
        }, null)
      ]
    );

    for (const [oldId, oldTeam] of Object.entries(oldTeams)) {
      if (!oldTeam || typeof oldTeam.name !== 'string' || !normalize(oldTeam.name)) continue;
      const teamId = crypto.randomUUID();
      const first = timestamp(oldTeam.first) || new Date();
      const last = timestamp(oldTeam.last) || first;
      const progress = Math.max(0, Math.min(4, Number(oldTeam.u) || 0));
      const teamResult = await client.query(
        `INSERT INTO teams(
           id, session_id, name, normalized_name, progress, current_page,
           help_requested_at, created_at, last_seen_at, submitted_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (session_id, normalized_name) DO NOTHING
         RETURNING id`,
        [
          teamId,
          sessionId,
          oldTeam.name.slice(0, 80),
          normalize(oldTeam.name),
          progress,
          String(oldTeam.page || 'home').slice(0, 40),
          oldTeam.help ? timestamp(oldTeam.helpAt) || last : null,
          first,
          last,
          timestamp(oldTeam.sub?.t)
        ]
      );
      if (!teamResult.rows.length) continue;

      for (const member of oldMembers(oldTeam, oldId)) {
        await client.query(
          `INSERT INTO team_members(id, team_id, name, role, token_hash, csrf_token, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            crypto.randomUUID(),
            teamId,
            member.name || 'Imported player',
            member.role || 'Existing team',
            hashToken(randomToken()),
            randomToken(24),
            member.last || last
          ]
        );
      }

      for (const unlock of Array.isArray(oldTeam.unlocks) ? oldTeam.unlocks : []) {
        const station = Number(unlock.s);
        if (station < 1 || station > 4) continue;
        await client.query(
          `INSERT INTO team_events(session_id, team_id, event_type, event_data, created_at)
           VALUES ($1, $2, 'unlock', $3::jsonb, $4)`,
          [sessionId, teamId, JSON.stringify({ station }), timestamp(unlock.t) || last]
        );
      }
      for (const hint of Array.isArray(oldTeam.hints) ? oldTeam.hints : []) {
        await client.query(
          `INSERT INTO team_events(session_id, team_id, event_type, event_data, created_at)
           VALUES ($1, $2, 'hint', $3::jsonb, $4)`,
          [sessionId, teamId, JSON.stringify({ hint: String(hint.h || '').slice(0, 1000) }), timestamp(hint.t) || last]
        );
      }
      if (oldTeam.sub && typeof oldTeam.sub.who === 'string') {
        const evidence = Array.isArray(oldTeam.sub.ev)
          ? oldTeam.sub.ev.filter(item => typeof item === 'string').slice(0, 30)
          : [];
        await client.query(
          `INSERT INTO submissions(team_id, accused, motive, evidence, score, correct, submitted_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
          [
            teamId,
            oldTeam.sub.who.slice(0, 100),
            String(oldTeam.sub.motive || '').slice(0, 5000),
            JSON.stringify(evidence),
            Math.max(0, Number(oldTeam.sub.pts) || 0),
            oldTeam.sub.who === 'Morgan Lee',
            timestamp(oldTeam.sub.t) || last
          ]
        );
      }
    }

    await client.query(
      'INSERT INTO legacy_imports(source_key, source_hash, session_id) VALUES ($1, $2, $3)',
      [SOURCE_KEY, sourceHash, sessionId]
    );
    await client.query('COMMIT');
    console.log('Imported legacy teams and submissions into a closed historical session.');
    console.log('The original data.json file was left unchanged. Imported session: ' + sessionId);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

main()
  .catch(error => {
    console.error('Legacy import failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());

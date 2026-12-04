'use strict';

require('./config');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pool, migrate } = require('./db');
const { hashPassword, verifyPassword, randomToken, hashToken } = require('./auth');
const { normalize, validateStory, publicStory, storyStats } = require('./domain');

const PORT = Number(process.env.PORT) || 8000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PUBLIC_URL = process.env.PUBLIC_URL || 'http://localhost:' + PORT;
const teamStreams = new Map();
const facilitatorStreams = new Map();
const loginAttempts = new Map();
const accessCodeAttempts = new Map();
const DUMMY_PASSWORD_HASH = hashPassword(randomToken());
const COOKIE_SECURE = process.env.NODE_ENV === 'production';
const WORDPRESS_ORIGIN = (() => {
  if (!process.env.WORDPRESS_ORIGIN) return '';
  const parsed = new URL(process.env.WORDPRESS_ORIGIN);
  if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('WORDPRESS_ORIGIN must be an HTTPS origin without a path, query, or fragment.');
  }
  return parsed.origin;
})();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};
const clientIp = req => process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-for']
  ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
  : req.socket.remoteAddress || 'unknown';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (res, status, value, headers = {}) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify(value));
};

const noContent = res => {
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
};

const parseCookies = header => Object.fromEntries(String(header || '')
  .split(';')
  .map(part => part.trim())
  .filter(Boolean)
  .map(part => {
    const index = part.indexOf('=');
    return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  }));

const cookie = (name, value, maxAge, extra = '') =>
  name + '=' + encodeURIComponent(value) +
  '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge +
  (COOKIE_SECURE ? '; Secure' : '') + extra;

function requireCsrf(req, auth) {
  if (!auth || req.headers['x-csrf-token'] !== auth.csrf_token) {
    throw new HttpError(403, 'The security token is missing or expired. Refresh and try again.');
  }
}

const cleanText = (value, limit = 500) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit);
};

async function readBody(req, maxBytes = 1024 * 1024) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > maxBytes) throw new HttpError(413, 'Request body is too large.');
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON.');
  }
}

async function authenticate(req) {
  const token = parseCookies(req.headers.cookie).dw_session;
  if (!token) return null;
  const result = await pool.query(
    `SELECT a.id AS auth_id, a.csrf_token, u.id, u.email, u.role,
            u.organization_id, u.must_change_password
       FROM auth_sessions a JOIN users u ON u.id = a.user_id
      WHERE a.token_hash = $1 AND a.expires_at > NOW()`,
    [hashToken(token)]
  );
  return result.rows[0] || null;
}

function requireRole(auth, roles) {
  if (!auth) throw new HttpError(401, 'Please sign in to continue.');
  if (!roles.includes(auth.role)) throw new HttpError(403, 'You do not have permission to perform this action.');
  if (auth.must_change_password) throw new HttpError(403, 'Change your temporary password before continuing.');
}

async function ownerAuth(req) {
  const auth = await authenticate(req);
  requireRole(auth, ['owner']);
  return auth;
}

async function customerAuth(req) {
  const auth = await authenticate(req);
  requireRole(auth, ['customer']);
  return auth;
}

async function sessionForFacilitator(sessionId, auth, lock = false) {
  if (!UUID_PATTERN.test(sessionId)) throw new HttpError(404, 'Session not found.');
  const result = await pool.query(
    `SELECT s.*, o.name AS organization_name, st.status AS story_status,
            st.slug AS story_slug, sv.definition
       FROM game_sessions s
       JOIN organizations o ON o.id = s.organization_id
       JOIN stories st ON st.id = s.story_id
       JOIN story_versions sv ON sv.story_id = s.story_id AND sv.version = s.story_version
      WHERE s.id = $1`,
    [sessionId]
  );
  const session = result.rows[0];
  if (!session) throw new HttpError(404, 'Session not found.');
  if (auth.role === 'customer' && session.facilitator_id !== auth.id) {
    throw new HttpError(403, 'This session is not assigned to your account.');
  }
  if (auth.role !== 'owner' && auth.role !== 'customer') {
    throw new HttpError(403, 'You do not have permission to view this session.');
  }
  if (lock && (session.story_status === 'archived' || session.status === 'archived' || session.status === 'ended')) {
    throw new HttpError(423, 'This session is closed and available as read-only history.');
  }
  return session;
}

async function refreshSchedule(session) {
  if (session.status === 'ended' || session.status === 'archived') return session;
  if (session.scheduled_end && new Date(session.scheduled_end).getTime() <= Date.now()) {
    const result = await pool.query(
      `UPDATE game_sessions SET status = 'ended', ended_at = COALESCE(ended_at, scheduled_end)
        WHERE id = $1 RETURNING *`,
      [session.id]
    );
    return { ...session, ...result.rows[0] };
  }
  return session;
}

async function teamContext(req, url) {
  const token = parseCookies(req.headers.cookie).dw_team;
  if (!token) throw new HttpError(401, 'Join your session before playing.');
  const joinCode = url.searchParams.get('join') || '';
  const result = await pool.query(
    `SELECT m.id AS member_id, m.name AS player_name, m.role, m.csrf_token, t.id AS team_id,
            t.name AS team_name, t.progress, s.id AS session_id, s.status AS session_status,
            s.scheduled_start, s.scheduled_end, st.status AS story_status,
            s.join_code_hash, sv.definition
       FROM team_members m
       JOIN teams t ON t.id = m.team_id
       JOIN game_sessions s ON s.id = t.session_id
       JOIN stories st ON st.id = s.story_id
       JOIN story_versions sv ON sv.story_id = s.story_id AND sv.version = s.story_version
      WHERE m.token_hash = $1`,
    [hashToken(token)]
  );
  if (!result.rows.length) throw new HttpError(401, 'Your team link has expired. Join the session again.');
  const context = result.rows[0];
  if (!joinCode || context.join_code_hash !== hashToken(joinCode)) {
    throw new HttpError(403, 'This team is not part of the session in the current link.');
  }
  const updated = await refreshSchedule({
    id: context.session_id,
    status: context.session_status,
    scheduled_end: context.scheduled_end
  });
  context.session_status = updated.status;
  return context;
}

function assertPlayable(context) {
  if (context.story_status === 'archived' || context.session_status === 'archived') {
    throw new HttpError(423, 'This story is archived. Play has been closed.');
  }
  if (context.session_status === 'ended') throw new HttpError(410, 'This session has ended.');
  if (context.scheduled_start && new Date(context.scheduled_start).getTime() > Date.now()) {
    throw new HttpError(423, 'This session has not started yet.');
  }
}

async function getTeamState(context) {
  const result = await pool.query(
    `SELECT s.status AS session_status, st.status AS story_status,
            t.id AS team_id, t.name, t.progress, t.current_page, t.help_requested_at,
            t.submitted_at, sub.accused, sub.score, sub.correct, sub.evidence,
            sub.motive, sub.submitted_at AS answer_submitted_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('station', (e.event_data->>'station')::int,
                                                         'at', e.created_at)
                                      ORDER BY e.created_at)
                        FROM team_events e WHERE e.team_id = t.id AND e.event_type = 'unlock'), '[]'::jsonb) AS unlocks,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('hint', e.event_data->>'hint', 'at', e.created_at)
                                      ORDER BY e.created_at)
                        FROM team_events e WHERE e.team_id = t.id AND e.event_type = 'hint'), '[]'::jsonb) AS hints
       FROM teams t
       JOIN game_sessions s ON s.id = t.session_id
       JOIN stories st ON st.id = s.story_id
       LEFT JOIN submissions sub ON sub.team_id = t.id
      WHERE t.id = $1`,
    [context.team_id]
  );
  return result.rows[0];
}

async function sessionSnapshot(sessionId) {
  const result = await pool.query(
    `SELECT s.id, s.company_name, s.status, s.started_at, s.ended_at, s.scheduled_start,
            s.scheduled_end, s.story_version, s.facilitator_id, o.name AS organization_name,
            st.status AS story_status, st.slug AS story_slug, sv.definition
       FROM game_sessions s
       JOIN organizations o ON o.id = s.organization_id
       JOIN stories st ON st.id = s.story_id
       JOIN story_versions sv ON sv.story_id = s.story_id AND sv.version = s.story_version
      WHERE s.id = $1`,
    [sessionId]
  );
  if (!result.rows.length) return null;
  const session = result.rows[0];
  const teamsResult = await pool.query(
    `SELECT t.id, t.name, t.progress, t.current_page, t.help_requested_at, t.created_at,
            t.last_seen_at, t.submitted_at, sub.accused, sub.motive, sub.evidence,
            sub.score, sub.correct, sub.submitted_at AS answer_submitted_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('station', (e.event_data->>'station')::int,
                                                         'at', e.created_at)
                                      ORDER BY e.created_at)
                        FROM team_events e WHERE e.team_id = t.id AND e.event_type = 'unlock'), '[]'::jsonb) AS unlocks,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('hint', e.event_data->>'hint', 'at', e.created_at)
                                      ORDER BY e.created_at)
                        FROM team_events e WHERE e.team_id = t.id AND e.event_type = 'hint'), '[]'::jsonb) AS hints,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('name', m.name, 'role', m.role)
                                      ORDER BY m.name)
                        FROM team_members m WHERE m.team_id = t.id), '[]'::jsonb) AS members
       FROM teams t
       LEFT JOIN submissions sub ON sub.team_id = t.id
      WHERE t.session_id = $1
      ORDER BY t.created_at`,
    [sessionId]
  );
  const ended = session.status === 'ended' || session.status === 'archived' || session.story_status === 'archived';
  return {
    session: {
      id: session.id,
      companyName: session.company_name,
      organizationName: session.organization_name,
      status: session.status,
      storyStatus: session.story_status,
      storySlug: session.story_slug,
      storyVersion: session.story_version,
      startedAt: session.started_at,
      endedAt: session.ended_at,
      scheduledStart: session.scheduled_start,
      scheduledEnd: session.scheduled_end,
      readOnly: session.story_status === 'archived' || session.status === 'archived' || session.status === 'ended'
    },
    eventEnded: ended,
    now: Date.now(),
    killer: session.definition.answer.killer,
    definition: session.definition,
    teams: teamsResult.rows
  };
}

function pushSse(client, data) {
  if (!client.res.writableEnded) client.res.write('data: ' + JSON.stringify(data) + '\n\n');
}

async function broadcastSession(sessionId) {
  const snapshot = await sessionSnapshot(sessionId);
  if (!snapshot) return;
  for (const client of facilitatorStreams.get(sessionId) || []) pushSse(client, snapshot);
  await Promise.all([...(teamStreams.get(sessionId) || [])].map(async client => {
    const state = await getTeamState(client.context);
    const isEnded = !state || state.session_status === 'ended' || state.session_status === 'archived' ||
      state.story_status === 'archived';
    pushSse(client, {
      eventEnded: isEnded,
      team: state?.story_status === 'archived' ? null : state,
      storyArchived: state?.story_status === 'archived'
    });
  }));
}

const addStream = (map, sessionId, client) => {
  if (!map.has(sessionId)) map.set(sessionId, new Set());
  map.get(sessionId).add(client);
};
const removeStream = (map, sessionId, client) => {
  const clients = map.get(sessionId);
  if (!clients) return;
  clients.delete(client);
  if (!clients.size) map.delete(sessionId);
};

function sendEventStream(req, res, map, sessionId, initialData, extra = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('data: ' + JSON.stringify(initialData) + '\n\n');
  const client = { res, ...extra };
  addStream(map, sessionId, client);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': keep-alive\n\n');
  }, 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    removeStream(map, sessionId, client);
  });
}

function notifySession(sessionId) {
  broadcastSession(sessionId).catch(error => {
    console.error('Could not update live session ' + sessionId + ':', error);
  });
}

async function createAuthSession(userId) {
  const token = randomToken();
  const csrf = randomToken(24);
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    'INSERT INTO auth_sessions(id, user_id, token_hash, csrf_token, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [crypto.randomUUID(), userId, hashToken(token), csrf, expires]
  );
  return { token, csrf, expires };
}

async function login(req, res) {
  const ip = clientIp(req);
  const attempts = loginAttempts.get(ip) || { count: 0, reset: Date.now() + 15 * 60 * 1000 };
  if (attempts.reset < Date.now()) {
    attempts.count = 0;
    attempts.reset = Date.now() + 15 * 60 * 1000;
  }
  if (attempts.count >= 10) throw new HttpError(429, 'Too many sign-in attempts. Try again in 15 minutes.');
  const body = await readBody(req);
  const email = cleanText(body.email, 254).toLowerCase();
  const password = String(body.password || '');
  const result = await pool.query(
    'SELECT id, email, password_hash, role, organization_id, must_change_password FROM users WHERE email = $1',
    [email]
  );
  const passwordMatches = verifyPassword(
    password.slice(0, 200),
    result.rows[0]?.password_hash || DUMMY_PASSWORD_HASH
  );
  if (password.length > 200 || !result.rows.length || !passwordMatches) {
    attempts.count += 1;
    loginAttempts.set(ip, attempts);
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  loginAttempts.delete(ip);
  const user = result.rows[0];
  const session = await createAuthSession(user.id);
  json(res, 200, {
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      mustChangePassword: user.must_change_password
    },
    csrfToken: session.csrf
  }, {
    'Set-Cookie': cookie('dw_session', session.token, Math.floor(SESSION_TTL_MS / 1000))
  });
}

async function addCustomer(body, owner) {
  const email = cleanText(body.email, 254).toLowerCase();
  const organizationName = cleanText(body.organizationName, 160);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !organizationName) {
    throw new HttpError(400, 'Enter a valid email address and company name.');
  }
  const temporaryPassword = randomToken(16);
  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO organizations(id, name, created_by) VALUES ($1, $2, $3)',
      [orgId, organizationName, owner.id]
    );
    await client.query(
      `INSERT INTO users(id, email, password_hash, role, organization_id, must_change_password)
       VALUES ($1, $2, $3, 'customer', $4, TRUE)`,
      [userId, email, hashPassword(temporaryPassword), orgId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') throw new HttpError(409, 'An account already exists for that email.');
    throw error;
  } finally {
    client.release();
  }
  return { organizationId: orgId, userId, email, organizationName, temporaryPassword };
}

async function createStory(body, owner) {
  const definition = validateStory(body.definition);
  const titleSlug = normalize(definition.identity.title)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'story';
  const slug = titleSlug + '-' + crypto.randomBytes(3).toString('hex');
  const result = await pool.query(
    `INSERT INTO stories(id, slug, owner_id, status, draft_definition)
     VALUES ($1, $2, $3, 'draft', $4::jsonb)
     RETURNING id, slug, status, current_version`,
    [crypto.randomUUID(), slug, owner.id, JSON.stringify(definition)]
  );
  return result.rows[0];
}

async function saveStory(storyId, body, owner) {
  if (!UUID_PATTERN.test(storyId)) throw new HttpError(404, 'Story not found.');
  const definition = validateStory(body.definition);
  const result = await pool.query(
    `UPDATE stories SET draft_definition = $1::jsonb, updated_at = NOW()
      WHERE id = $2 AND owner_id = $3 AND status <> 'archived'
      RETURNING id, slug, status, current_version`,
    [JSON.stringify(definition), storyId, owner.id]
  );
  if (!result.rows.length) throw new HttpError(404, 'Story not found or archived.');
  return result.rows[0];
}

async function publishStory(storyId, owner) {
  if (!UUID_PATTERN.test(storyId)) throw new HttpError(404, 'Story not found.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, current_version, draft_definition, status
         FROM stories WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
      [storyId, owner.id]
    );
    if (!result.rows.length || result.rows[0].status === 'archived') {
      throw new HttpError(404, 'Story not found or archived.');
    }
    const story = result.rows[0];
    const definition = validateStory(story.draft_definition);
    const version = (story.current_version || 0) + 1;
    await client.query(
      'INSERT INTO story_versions(story_id, version, definition) VALUES ($1, $2, $3::jsonb)',
      [storyId, version, JSON.stringify(definition)]
    );
    await client.query(
      `UPDATE stories SET status = 'published', current_version = $1, updated_at = NOW()
        WHERE id = $2`,
      [version, storyId]
    );
    await client.query('COMMIT');
    return { version };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function createGameSession(body, owner) {
  const orgId = String(body.organizationId || '');
  const facilitatorId = String(body.facilitatorId || '');
  const storyId = String(body.storyId || '');
  if (![orgId, facilitatorId, storyId].every(value => UUID_PATTERN.test(value))) {
    throw new HttpError(400, 'Choose a company, assigned facilitator, and published story.');
  }
  const storyResult = await pool.query(
    `SELECT id, current_version FROM stories
      WHERE id = $1 AND owner_id = $2 AND status = 'published'`,
    [storyId, owner.id]
  );
  if (!storyResult.rows.length || !storyResult.rows[0].current_version) {
    throw new HttpError(400, 'Choose a published story.');
  }
  const accountResult = await pool.query(
    `SELECT id FROM users WHERE id = $1 AND organization_id = $2 AND role = 'customer'`,
    [facilitatorId, orgId]
  );
  if (!accountResult.rows.length) {
    throw new HttpError(400, 'The facilitator must belong to the selected company.');
  }
  const companyName = cleanText(body.companyName, 160);
  if (!companyName) throw new HttpError(400, 'Enter the customer or booking name.');
  const accessCode = cleanText(body.accessCode, 32).toUpperCase();
  if (accessCode.length < 6 || !/^[A-Z0-9-]+$/.test(accessCode)) {
    throw new HttpError(400, 'Access codes must be 6-32 letters, numbers, or hyphens.');
  }
  const start = body.scheduledStart ? new Date(body.scheduledStart) : null;
  const end = body.scheduledEnd ? new Date(body.scheduledEnd) : null;
  if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime())) ||
      (end && start && end <= start) || (end && !start && end <= new Date())) {
    throw new HttpError(400, 'Scheduled end must be after the start time (or after now for a manual start).');
  }
  const joinCode = randomToken(24);
  const sessionId = crypto.randomUUID();
  const status = start && start.getTime() > Date.now() ? 'scheduled' : 'active';
  await pool.query(
    `INSERT INTO game_sessions(
       id, organization_id, story_id, story_version, facilitator_id, company_name,
       join_code_hash, access_code_hash, status, scheduled_start, scheduled_end
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      sessionId, orgId, storyId, storyResult.rows[0].current_version, facilitatorId,
      companyName, hashToken(joinCode), hashPassword(accessCode), status, start, end
    ]
  );
  return {
    id: sessionId,
    joinUrl: new URL('/play.html?join=' + encodeURIComponent(joinCode), PUBLIC_URL).toString(),
    accessCode
  };
}

async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method;

  if (route === '/api/auth/login' && method === 'POST') return login(req, res);
  if (route === '/api/auth/me' && method === 'GET') {
    const auth = await authenticate(req);
    if (!auth) throw new HttpError(401, 'Please sign in to continue.');
    return json(res, 200, {
      user: {
        id: auth.id,
        email: auth.email,
        role: auth.role,
        organizationId: auth.organization_id,
        mustChangePassword: auth.must_change_password
      },
      csrfToken: auth.csrf_token
    });
  }
  if (route === '/api/auth/logout' && method === 'POST') {
    const auth = await authenticate(req);
    if (auth) {
      requireCsrf(req, auth);
      await pool.query('DELETE FROM auth_sessions WHERE id = $1', [auth.auth_id]);
    }
    res.setHeader('Set-Cookie', cookie('dw_session', '', 0));
    return noContent(res);
  }
  if (route === '/api/auth/password' && method === 'POST') {
    const auth = await authenticate(req);
    if (!auth) throw new HttpError(401, 'Please sign in to continue.');
    requireCsrf(req, auth);
    const body = await readBody(req);
    const password = String(body.password || '');
    if (password.length < 14 || password.length > 200) {
      throw new HttpError(400, 'Use a password between 14 and 200 characters.');
    }
    await pool.query(
      'UPDATE users SET password_hash = $1, must_change_password = FALSE WHERE id = $2',
      [hashPassword(password), auth.id]
    );
    await pool.query('DELETE FROM auth_sessions WHERE user_id = $1 AND id <> $2', [auth.id, auth.auth_id]);
    return json(res, 200, { ok: true });
  }

  if (route.startsWith('/api/owner/')) {
    const auth = await ownerAuth(req);
    if (method !== 'GET') requireCsrf(req, auth);
    if (route === '/api/owner/customers' && method === 'GET') {
      const result = await pool.query(
        `SELECT o.id AS organization_id, o.name AS organization_name, u.id AS user_id,
                u.email, u.created_at
           FROM organizations o JOIN users u ON u.organization_id = o.id
          WHERE u.role = 'customer' ORDER BY o.name`
      );
      return json(res, 200, { customers: result.rows });
    }
    if (route === '/api/owner/customers' && method === 'POST') {
      const created = await addCustomer(await readBody(req), auth);
      return json(res, 201, created);
    }
    const customerDelete = /^\/api\/owner\/customers\/([^/]+)$/.exec(route);
    if (customerDelete && method === 'DELETE') {
      const organizationId = customerDelete[1];
      if (!UUID_PATTERN.test(organizationId)) throw new HttpError(404, 'Customer account not found.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const org = await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
        if (!org.rows.length) throw new HttpError(404, 'Customer account not found.');
        await client.query(
          "DELETE FROM users WHERE organization_id = $1 AND role = 'customer'",
          [organizationId]
        );
        await client.query('DELETE FROM organizations WHERE id = $1', [organizationId]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return noContent(res);
    }
    if (route === '/api/owner/stories' && method === 'GET') {
      const result = await pool.query(
        `SELECT s.id, s.slug, s.status, s.current_version, s.updated_at,
                s.draft_definition, sv.definition AS published_definition
           FROM stories s
           LEFT JOIN story_versions sv ON sv.story_id = s.id AND sv.version = s.current_version
          WHERE s.owner_id = $1 ORDER BY s.updated_at DESC`,
        [auth.id]
      );
      return json(res, 200, { stories: result.rows });
    }
    if (route === '/api/owner/stories' && method === 'POST') {
      return json(res, 201, { story: await createStory(await readBody(req), auth) });
    }
    const storyPublish = /^\/api\/owner\/stories\/([^/]+)\/publish$/.exec(route);
    if (storyPublish && method === 'POST') {
      return json(res, 200, await publishStory(storyPublish[1], auth));
    }
    const storyArchive = /^\/api\/owner\/stories\/([^/]+)\/archive$/.exec(route);
    if (storyArchive && method === 'POST') {
      const result = await pool.query(
        `UPDATE stories SET status = 'archived', updated_at = NOW()
          WHERE id = $1 AND owner_id = $2 RETURNING id`,
        [storyArchive[1], auth.id]
      );
      if (!result.rows.length) throw new HttpError(404, 'Story not found.');
      await pool.query(
        `UPDATE game_sessions SET status = 'ended', ended_at = COALESCE(ended_at, NOW())
          WHERE story_id = $1 AND status IN ('scheduled', 'active')`,
        [storyArchive[1]]
      );
      const sessions = await pool.query('SELECT id FROM game_sessions WHERE story_id = $1', [storyArchive[1]]);
      for (const row of sessions.rows) notifySession(row.id);
      return noContent(res);
    }
    const storyDraft = /^\/api\/owner\/stories\/([^/]+)$/.exec(route);
    if (storyDraft && method === 'PUT') {
      return json(res, 200, { story: await saveStory(storyDraft[1], await readBody(req), auth) });
    }
    if (route === '/api/owner/sessions' && method === 'GET') {
      const result = await pool.query(
        `SELECT s.id, s.company_name, s.status, s.story_version, s.scheduled_start,
                s.scheduled_end, s.started_at, s.ended_at, s.created_at,
                o.id AS organization_id, o.name AS organization_name,
                u.id AS facilitator_id, u.email AS facilitator_email,
                st.id AS story_id, st.slug AS story_slug, st.status AS story_status
           FROM game_sessions s
           JOIN organizations o ON o.id = s.organization_id
           JOIN users u ON u.id = s.facilitator_id
           JOIN stories st ON st.id = s.story_id
          ORDER BY s.created_at DESC`
      );
      return json(res, 200, { sessions: result.rows });
    }
    if (route === '/api/owner/sessions' && method === 'POST') {
      return json(res, 201, await createGameSession(await readBody(req), auth));
    }
    const sessionDelete = /^\/api\/owner\/sessions\/([^/]+)$/.exec(route);
    if (sessionDelete && method === 'DELETE') {
      if (!UUID_PATTERN.test(sessionDelete[1])) throw new HttpError(404, 'Session not found.');
      const result = await pool.query('DELETE FROM game_sessions WHERE id = $1 RETURNING id', [sessionDelete[1]]);
      if (!result.rows.length) throw new HttpError(404, 'Session not found.');
      return noContent(res);
    }
    if (route === '/api/owner/history' && method === 'GET') {
      const result = await pool.query(
        `SELECT s.id, s.company_name, o.name AS organization_name, st.slug AS story_slug,
                s.story_version, s.status, s.started_at, s.ended_at,
                COUNT(DISTINCT t.id)::int AS plays,
                COUNT(DISTINCT t.id) FILTER (WHERE t.submitted_at IS NOT NULL)::int AS completed,
                COUNT(DISTINCT t.id) FILTER (WHERE t.submitted_at IS NULL)::int AS incomplete,
                ROUND((AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60)
                  FILTER (WHERE s.ended_at IS NOT NULL AND s.started_at IS NOT NULL))::numeric, 1) AS duration_minutes
           FROM game_sessions s
           JOIN organizations o ON o.id = s.organization_id
           JOIN stories st ON st.id = s.story_id
           LEFT JOIN teams t ON t.session_id = s.id
          GROUP BY s.id, o.name, st.slug ORDER BY s.created_at DESC`
      );
      return json(res, 200, { history: result.rows });
    }
    if (route === '/api/owner/session-snapshot' && method === 'GET') {
      const id = url.searchParams.get('id') || '';
      await sessionForFacilitator(id, auth);
      return json(res, 200, await sessionSnapshot(id));
    }
    throw new HttpError(404, 'Owner API route not found.');
  }

  if (route === '/api/customer/history' && method === 'GET') {
    const auth = await customerAuth(req);
    const result = await pool.query(
      `SELECT s.id, s.company_name, st.slug AS story_slug, s.story_version,
              s.status, s.started_at, s.ended_at,
              COUNT(DISTINCT t.id)::int AS plays,
              COUNT(DISTINCT t.id) FILTER (WHERE t.submitted_at IS NOT NULL)::int AS completed,
              COUNT(DISTINCT t.id) FILTER (WHERE t.submitted_at IS NULL)::int AS incomplete,
              ROUND((AVG(EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60)
                FILTER (WHERE s.ended_at IS NOT NULL AND s.started_at IS NOT NULL))::numeric, 1) AS duration_minutes
         FROM game_sessions s
         JOIN stories st ON st.id = s.story_id
         LEFT JOIN teams t ON t.session_id = s.id
        WHERE s.facilitator_id = $1
        GROUP BY s.id, st.slug ORDER BY s.created_at DESC`,
      [auth.id]
    );
    return json(res, 200, { history: result.rows });
  }

  if (route === '/api/facilitator/sessions' && method === 'GET') {
    const auth = await authenticate(req);
    requireRole(auth, ['owner', 'customer']);
    const result = await pool.query(
      `SELECT s.id, s.company_name, s.status, s.story_version, s.scheduled_start,
              s.scheduled_end, s.started_at, s.ended_at, s.created_at,
              o.name AS organization_name, st.slug AS story_slug,
              st.status AS story_status
         FROM game_sessions s
         JOIN organizations o ON o.id = s.organization_id
         JOIN stories st ON st.id = s.story_id
        WHERE ($1 = 'owner' OR s.facilitator_id = $2)
        ORDER BY s.created_at DESC`,
      [auth.role, auth.id]
    );
    return json(res, 200, { sessions: result.rows });
  }
  const facilitatorSession = /^\/api\/facilitator\/sessions\/([^/]+)(?:\/(end|clear-help))?$/.exec(route);
  if (facilitatorSession && method === 'GET' && !facilitatorSession[2]) {
    const auth = await authenticate(req);
    requireRole(auth, ['owner', 'customer']);
    await sessionForFacilitator(facilitatorSession[1], auth);
    return json(res, 200, await sessionSnapshot(facilitatorSession[1]));
  }
  if (facilitatorSession && method === 'POST' && facilitatorSession[2]) {
    const auth = await authenticate(req);
    requireRole(auth, ['owner', 'customer']);
    requireCsrf(req, auth);
    const session = await sessionForFacilitator(facilitatorSession[1], auth, true);
    const body = await readBody(req);
    if (facilitatorSession[2] === 'end') {
      if (body.confirm !== true) throw new HttpError(400, 'Confirm ending the session.');
      await pool.query(
        `UPDATE game_sessions SET status = 'ended', ended_at = COALESCE(ended_at, NOW())
          WHERE id = $1 AND status <> 'ended'`,
        [session.id]
      );
    } else {
      const teamId = String(body.teamId || '');
      if (!UUID_PATTERN.test(teamId)) throw new HttpError(400, 'Choose a valid team.');
      const updated = await pool.query(
        `UPDATE teams SET help_requested_at = NULL
          WHERE id = $1 AND session_id = $2 RETURNING id`,
        [teamId, session.id]
      );
      if (!updated.rows.length) throw new HttpError(404, 'Team not found.');
    }
    notifySession(session.id);
    return noContent(res);
  }
  const facilitatorStream = /^\/api\/facilitator\/stream\/([^/]+)$/.exec(route);
  if (facilitatorStream && method === 'GET') {
    const auth = await authenticate(req);
    requireRole(auth, ['owner', 'customer']);
    await sessionForFacilitator(facilitatorStream[1], auth);
    const snapshot = await sessionSnapshot(facilitatorStream[1]);
    return sendEventStream(req, res, facilitatorStreams, facilitatorStream[1], snapshot);
  }

  if (route === '/api/play/bootstrap' && method === 'GET') {
    const joinCode = url.searchParams.get('join') || '';
    const result = await pool.query(
      `SELECT s.id, s.status, s.scheduled_start, s.scheduled_end,
              st.status AS story_status, sv.definition
         FROM game_sessions s
         JOIN stories st ON st.id = s.story_id
         JOIN story_versions sv ON sv.story_id = s.story_id AND sv.version = s.story_version
        WHERE s.join_code_hash = $1`,
      [hashToken(joinCode)]
    );
    if (!result.rows.length) throw new HttpError(404, 'Session link is invalid.');
    const session = await refreshSchedule(result.rows[0]);
    if (session.story_status === 'archived') throw new HttpError(423, 'This story is archived and no longer accepting play.');
    if (session.status === 'ended') throw new HttpError(410, 'This session has ended.');
    if (session.scheduled_start && new Date(session.scheduled_start).getTime() > Date.now()) {
      throw new HttpError(423, 'This session has not started yet.');
    }
    return json(res, 200, {
      identity: session.definition.identity,
      roles: session.definition.roles,
      story: publicStory(session.definition),
      joinCode
    });
  }
  if (route === '/api/play/join' && method === 'POST') {
    const body = await readBody(req);
    const joinCode = cleanText(body.joinCode, 128);
    const accessCode = cleanText(body.accessCode, 32).toUpperCase();
    const teamName = cleanText(body.teamName, 80);
    const playerName = cleanText(body.playerName, 80);
    const role = cleanText(body.role, 60);
    if (!joinCode || !teamName || !playerName) {
      throw new HttpError(400, 'Enter the team name, your name, and session access code.');
    }
    const sessionResult = await pool.query(
      `SELECT s.*, st.status AS story_status, sv.definition
         FROM game_sessions s
         JOIN stories st ON st.id = s.story_id
         JOIN story_versions sv ON sv.story_id = s.story_id AND sv.version = s.story_version
        WHERE s.join_code_hash = $1`,
      [hashToken(joinCode)]
    );
    if (!sessionResult.rows.length) throw new HttpError(404, 'Session link is invalid.');
    const session = await refreshSchedule(sessionResult.rows[0]);
    assertPlayable({ ...session, scheduled_start: session.scheduled_start });
    const ip = clientIp(req);
    const attemptKey = ip + ':' + session.id;
    const attempts = accessCodeAttempts.get(attemptKey) || { count: 0, reset: Date.now() + 15 * 60 * 1000 };
    if (attempts.reset < Date.now()) {
      attempts.count = 0;
      attempts.reset = Date.now() + 15 * 60 * 1000;
    }
    if (attempts.count >= 10) throw new HttpError(429, 'Too many access-code attempts. Try again in 15 minutes.');
    if (!verifyPassword(accessCode, session.access_code_hash)) {
      attempts.count += 1;
      accessCodeAttempts.set(attemptKey, attempts);
      throw new HttpError(401, 'The session access code is incorrect.');
    }
    accessCodeAttempts.delete(attemptKey);
    if (!session.definition.roles.includes(role)) throw new HttpError(400, 'Choose a role from the list.');
    const teamId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    const memberToken = randomToken();
    const teamCsrf = randomToken(24);
    const normalizedName = normalize(teamName);
    const client = await pool.connect();
    let actualTeamId;
    try {
      await client.query('BEGIN');
      const lockedSession = await client.query(
        `SELECT s.status, s.scheduled_start, s.scheduled_end, st.status AS story_status
           FROM game_sessions s JOIN stories st ON st.id = s.story_id
          WHERE s.id = $1 FOR UPDATE OF s`,
        [session.id]
      );
      if (!lockedSession.rows.length) throw new HttpError(404, 'Session not found.');
      assertPlayable({
        ...lockedSession.rows[0],
        session_status: lockedSession.rows[0].status
      });
      const inserted = await client.query(
        `INSERT INTO teams(id, session_id, name, normalized_name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (session_id, normalized_name) DO UPDATE SET last_seen_at = NOW()
         RETURNING id`,
        [teamId, session.id, teamName, normalizedName]
      );
      actualTeamId = inserted.rows[0].id;
      await client.query(
        `INSERT INTO team_members(id, team_id, name, role, token_hash, csrf_token)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [memberId, actualTeamId, playerName, role, hashToken(memberToken), teamCsrf]
      );
      await client.query(
        `INSERT INTO team_events(session_id, team_id, member_id, event_type, event_data)
         VALUES ($1, $2, $3, 'join', '{}'::jsonb)`,
        [session.id, actualTeamId, memberId]
      );
      await client.query(
        `UPDATE game_sessions SET status = 'active',
             started_at = COALESCE(started_at, NOW())
          WHERE id = $1 AND status IN ('scheduled', 'active')`,
        [session.id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    notifySession(session.id);
    return json(res, 201, {
      teamId: actualTeamId,
      teamName,
      playerName,
      role,
      csrfToken: teamCsrf
    }, {
      'Set-Cookie': cookie('dw_team', memberToken, 60 * 60 * 12)
    });
  }
  if (route === '/api/play/state' && method === 'GET') {
    const context = await teamContext(req, url);
    if (context.story_status === 'archived') {
      throw new HttpError(423, 'This story has been archived. Contact your facilitator for help.');
    }
    const state = await getTeamState(context);
    if (!state) throw new HttpError(404, 'Team not found.');
    const ended = state.session_status === 'ended' || state.session_status === 'archived' ||
      state.story_status === 'archived';
    const sub = state.accused ? {
      accused: state.accused,
      motive: state.motive,
      evidence: state.evidence,
      score: state.score,
      correct: state.correct
    } : null;
    return json(res, 200, {
      team: {
        id: state.team_id,
        name: state.name,
        progress: state.progress,
        currentPage: state.current_page,
        playerName: context.player_name,
        role: context.role
      },
      eventEnded: ended,
      storyArchived: state.story_status === 'archived',
      submission: sub,
      story: publicStory(context.definition, ended || !!sub, state.progress),
      killer: ended || sub ? context.definition.answer.killer : undefined,
      csrfToken: context.csrf_token
    });
  }
  if (route === '/api/play/event' && method === 'POST') {
    const context = await teamContext(req, url);
    assertPlayable(context);
    if (req.headers['x-csrf-token'] !== context.csrf_token) {
      throw new HttpError(403, 'The team security token is missing or expired. Rejoin the session.');
    }
    const body = await readBody(req);
    const type = cleanText(body.type, 30);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const teamResult = await client.query(
        `SELECT t.* FROM teams t
          WHERE t.id = $1 AND t.session_id = $2 FOR UPDATE`,
        [context.team_id, context.session_id]
      );
      if (!teamResult.rows.length) throw new HttpError(404, 'Team not found.');
      const team = teamResult.rows[0];
      let eventData = {};
      if (type === 'ping' || type === 'page') {
        const page = cleanText(body.page || team.current_page, 40);
        await client.query(
          `UPDATE teams SET last_seen_at = NOW(), current_page = $1 WHERE id = $2`,
          [page, team.id]
        );
        await client.query(
          'UPDATE team_members SET last_seen_at = NOW() WHERE id = $1',
          [context.member_id]
        );
        eventData = { page };
      } else if (type === 'unlock') {
        const stationNumber = Number(body.station);
        const station = context.definition.stations[stationNumber - 1];
        if (!station || stationNumber > Number(team.progress) + 1) {
          throw new HttpError(409, 'Complete the previous station before unlocking this clue.');
        }
        if (stationNumber > team.progress && normalize(body.code) !== normalize(station.unlockCode)) {
          throw new HttpError(400, 'The station code is incorrect.');
        }
        if (stationNumber > team.progress) {
          await client.query('UPDATE teams SET progress = $1, last_seen_at = NOW() WHERE id = $2', [stationNumber, team.id]);
          eventData = { station: stationNumber };
        } else {
          eventData = { station: stationNumber, repeated: true };
        }
      } else if (type === 'hint') {
        const stationNumber = Number(body.station);
        const hintIndex = Number(body.hintIndex);
        const hints = context.definition.stations[stationNumber - 1]?.hints || [];
        if (!Number.isInteger(hintIndex) || hintIndex < 0 || hintIndex >= hints.length) {
          throw new HttpError(400, 'That hint does not exist.');
        }
        eventData = { station: stationNumber, hint: hints[hintIndex] };
      } else if (type === 'help') {
        await client.query('UPDATE teams SET help_requested_at = NOW(), last_seen_at = NOW() WHERE id = $1', [team.id]);
      } else if (type === 'submit') {
        if (team.submitted_at) throw new HttpError(409, 'This team has already submitted its answer.');
        if (Number(team.progress) < context.definition.stations.length) {
          throw new HttpError(409, 'Complete all stations before submitting your case.');
        }
        const existing = await client.query('SELECT team_id FROM submissions WHERE team_id = $1', [team.id]);
        if (existing.rows.length) throw new HttpError(409, 'This team has already submitted its answer.');
        const submission = storyStats(context.definition, body);
        await client.query(
          `INSERT INTO submissions(team_id, accused, motive, evidence, score, correct)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
          [team.id, submission.accused, submission.motive, JSON.stringify(submission.evidence), submission.score, submission.correct]
        );
        await client.query('UPDATE teams SET submitted_at = NOW(), last_seen_at = NOW() WHERE id = $1', [team.id]);
        eventData = { accused: submission.accused, score: submission.score };
      } else {
        throw new HttpError(400, 'Unsupported team event.');
      }
      await client.query(
        `INSERT INTO team_events(session_id, team_id, member_id, event_type, event_data)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [context.session_id, team.id, context.member_id, type, JSON.stringify(eventData)]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    notifySession(context.session_id);
    return noContent(res);
  }
  if (route === '/api/play/stream' && method === 'GET') {
    const context = await teamContext(req, url);
    const state = await getTeamState(context);
    if (context.story_status === 'archived') {
      return sendEventStream(req, res, teamStreams, context.session_id, {
        eventEnded: true,
        team: null,
        storyArchived: true
      }, { context });
    }
    const ended = !state || state.session_status === 'ended' || state.session_status === 'archived' ||
      state.story_status === 'archived';
    return sendEventStream(req, res, teamStreams, context.session_id, {
      eventEnded: ended,
      team: state,
      storyArchived: state?.story_status === 'archived'
    }, { context });
  }

  throw new HttpError(404, 'API route not found.');
}

function serveStatic(req, res, url) {
  let requested = url.pathname;
  if (requested === '/') requested = '/platform.html';
  if (requested === '/index.html') requested = '/play.html';
  if (requested === '/admin.html') requested = '/facilitator.html';
  let decoded;
  try {
    decoded = decodeURIComponent(requested);
  } catch {
    throw new HttpError(400, 'Invalid URL path.');
  }
  const allowed = new Set(['/platform.html', '/owner.html', '/facilitator.html', '/play.html']);
  if (!allowed.has(decoded) && !decoded.startsWith('/assets/')) throw new HttpError(404, 'File not found.');
  const fullPath = path.resolve(__dirname, '.' + decoded);
  const relative = path.relative(__dirname, fullPath);
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new HttpError(403, 'Forbidden.');
  fs.readFile(fullPath, (error, content) => {
    if (error) {
      if (!res.headersSent) json(res, 404, { error: 'File not found.' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(fullPath)] || 'application/octet-stream',
      'Cache-Control': decoded.endsWith('.html') ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(content);
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!process.env.WORDPRESS_ORIGIN) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  const allowedFrameOrigin = WORDPRESS_ORIGIN ? ' ' + WORDPRESS_ORIGIN : '';
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; frame-src https://www.youtube-nocookie.com https://www.youtube.com; " +
    "connect-src 'self'; form-action 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'" + allowedFrameOrigin);

  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    return serveStatic(req, res, url);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : Number(error.status) || 500;
    if (status >= 500) console.error('Request failed:', error);
    if (!res.headersSent) json(res, status, { error: status === 500 ? 'A server error occurred.' : error.message });
    else res.end();
  }
}

async function start() {
  const publicUrl = new URL(PUBLIC_URL);
  if (process.env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') {
    throw new Error('Production PUBLIC_URL must use HTTPS.');
  }
  await migrate();
  const owners = await pool.query("SELECT COUNT(*)::int AS count FROM users WHERE role = 'owner'");
  if (!owners.rows[0].count) {
    throw new Error('No owner account exists. Run npm run migrate with OWNER_EMAIL and OWNER_PASSWORD first.');
  }
  const server = http.createServer((req, res) => void handleRequest(req, res));
  server.listen(PORT, () => {
    console.log('Story platform: ' + publicUrl.origin);
    console.log('Owner portal: ' + new URL('/owner.html', publicUrl).toString());
    console.log('Facilitator portal: ' + new URL('/facilitator.html', publicUrl).toString());
  });
  const scheduleTimer = setInterval(async () => {
    try {
      const ended = await pool.query(
        `UPDATE game_sessions SET status = 'ended', ended_at = COALESCE(ended_at, scheduled_end)
          WHERE status IN ('scheduled', 'active') AND scheduled_end <= NOW()
          RETURNING id`
      );
      for (const row of ended.rows) notifySession(row.id);
    } catch (error) {
      console.error('Could not expire scheduled sessions:', error);
    }
  }, 60000);
  const stop = async () => {
    clearInterval(scheduleTimer);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

start().catch(async error => {
  console.error('Could not start the story platform:', error.message);
  await pool.end();
  process.exitCode = 1;
});

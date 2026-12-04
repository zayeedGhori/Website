/* Dead Weight server. No npm install needed (Node 16+).
 *   ADMIN_PASSWORD=yourpassword node server.js
 * Teams:  http://localhost:8000      Facilitator: http://localhost:8000/admin.html
 */
const http = require('http'),
  fs = require('fs'),
  path = require('path');
const PORT = process.env.PORT || 8000;
const PASS = process.env.ADMIN_PASSWORD || 'deadweight'; // CHANGE THIS
const KILLER = 'Morgan Lee';
const DATA = path.join(__dirname, 'data.json');
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4'
};

const normalizeTeamName = value => String(value || '')
  .normalize('NFKC')
  .trim()
  .replace(/\s+/g, ' ')
  .toLowerCase();
const teamIdFor = name => 'team:' + normalizeTeamName(name);
let teams = Object.create(null);
let eventEnded = false;
let winner = null;
const clients = new Set();
const teamClients = new Set();
const cl = (v, n = 200) => String(v == null ? '' : v).slice(0, n);

function createTeam(name, id) {
  return {
    id,
    name,
    first: Date.now(),
    last: 0,
    page: 'home',
    unlocks: [],
    hints: [],
    help: false,
    u: 0,
    members: Object.create(null),
    stationVisits: [],
    lastStation: null
  };
}

function loadTeams(savedTeams) {
  Object.entries(savedTeams || {}).forEach(([oldId, old]) => {
    if (!old || !old.name) return;
    const id = teamIdFor(old.name);
    const team = teams[id] || (teams[id] = createTeam(cl(old.name, 60), id));
    const oldFirst = Number(old.first) || Date.now();
    const oldLast = Number(old.last) || oldFirst;

    team.first = Math.min(team.first, oldFirst);
    if (oldLast >= team.last) team.page = cl(old.page || team.page, 20);
    team.last = Math.max(team.last, oldLast);
    team.u = Math.max(team.u, Number(old.u) || 0);
    team.unlocks = [...team.unlocks, ...(Array.isArray(old.unlocks) ? old.unlocks : [])]
      .filter((entry, index, list) => list.findIndex(item => item.s === entry.s) === index);
    team.hints.push(...(Array.isArray(old.hints) ? old.hints : []));
    team.help = team.help || !!old.help;
    team.helpAt = Math.max(team.helpAt || 0, Number(old.helpAt) || 0);
    team.sub = team.sub || old.sub || null;
    team.stationVisits = [...new Set([
      ...team.stationVisits,
      ...(Array.isArray(old.stationVisits)
        ? old.stationVisits
        : (Array.isArray(old.unlocks) ? old.unlocks.map(entry => entry.s) : []))
    ])];
    if (!team.lastStation || (old.lastStation && old.lastStation.t > team.lastStation.t)) {
      team.lastStation = old.lastStation || team.lastStation;
    }

    if (old.members && typeof old.members === 'object' && !Array.isArray(old.members)) {
      Object.assign(team.members, old.members);
    } else {
      const memberId = cl(old.id || oldId, 20).replace(/\W/g, '');
      if (memberId) {
        team.members[memberId] = {
          id: memberId,
          name: (Array.isArray(old.roles) ? old.roles : []).filter(Boolean).map(value => cl(value, 40)).join(', ') || 'Existing player',
          role: 'Existing team',
          page: cl(old.page || 'home', 20),
          last: oldLast
        };
      }
    }
  });
}

try {
  const saved = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    if (saved.teams && typeof saved.teams === 'object' && !Array.isArray(saved.teams)) {
      eventEnded = !!saved.eventEnded;
      winner = saved.winner || null;
      loadTeams(saved.teams);
    } else {
      loadTeams(saved);
    }
  }
} catch (e) {}
const save = () => fs.writeFile(DATA, JSON.stringify({ eventEnded, winner, teams }), error => {
  if (error) console.error('Could not save event data:', error);
});
const snap = () => JSON.stringify({
  now: Date.now(),
  killer: KILLER,
  eventEnded,
  winner,
  teams: Object.values(teams)
});
const push = () => {
  const s = 'data: ' + snap() + '\n\n';
  clients.forEach(c => c.write(s));
};
const teamState = teamId => {
  const team = teamId && teams[teamId];
  return {
    eventEnded,
    winner,
    team: team ? {
      u: team.u,
      submitted: !!team.sub,
      submission: team.sub || null
    } : null,
    stationEvent: team ? team.lastStation : null
  };
};
const sendTeamState = client => client.res.write('data: ' + JSON.stringify(teamState(client.teamId)) + '\n\n');
const pushTeams = () => teamClients.forEach(sendTeamState);

function event(b) {
  if (!b || !b.id || !b.team) return;
  const memberId = cl(b.id, 20).replace(/\W/g, '');
  const name = cl(b.team, 60).trim();
  const normalizedName = normalizeTeamName(name);
  if (!memberId || !normalizedName) return;
  const id = teamIdFor(name);
  const t = teams[id] || (teams[id] = createTeam(name, id));
  const member = t.members[memberId] || (t.members[memberId] = {
    id: memberId,
    name: '',
    role: '',
    page: 'home',
    last: Date.now()
  });
  member.name = cl(b.player || 'Player', 60);
  member.role = cl(b.role, 40);
  member.page = cl(b.page, 20);
  member.last = Date.now();
  t.name = t.name || name;
  t.page = member.page;
  t.last = Date.now();
  const station = /^s([1-4])$/.exec(member.page);
  if (station) {
    const stationNumber = Number(station[1]);
    if (!t.stationVisits.includes(stationNumber)) {
      t.stationVisits.push(stationNumber);
      t.lastStation = {
        id: Date.now() + '-' + memberId,
        team: t.name,
        station: stationNumber,
        t: Date.now()
      };
    }
  }
  if (b.type === 'unlock') {
    const s = +b.station;
    if (s >= 1 && s <= 4 && !t.unlocks.some(x => x.s === s)) {
      t.unlocks.push({
        s,
        t: Date.now()
      });
      t.u = Math.max(t.u, s);
    }
  }
  if (b.type === 'hint') t.hints.push({
    h: cl(b.h, 60),
    t: Date.now()
  });
  if (b.type === 'help') {
    t.help = true;
    t.helpAt = Date.now();
  }
  if (b.type === 'submit' && !t.sub) {
    t.sub = {
      who: cl(b.who, 60),
      pts: +b.pts || 0,
      motive: cl(b.motive, 2000),
      ev: (Array.isArray(b.ev) ? b.ev : []).slice(0, 10).map(e => cl(e, 80)),
      t: Date.now()
    };
    if (!winner && t.sub.who === KILLER) {
      winner = {
        id: Date.now() + '-' + id,
        team: t.name,
        t: t.sub.t
      };
    }
  }
  save();
  push();
  pushTeams();
}

function admin(req, url) {
  return (req.headers['x-admin'] || url.searchParams.get('key')) === PASS;
}

function body(req, cb) {
  let d = '';
  req.on('data', c => {
    d += c;
    if (d.length > 20000) req.destroy();
  });
  req.on('end', () => {
    try {
      cb(JSON.parse(d || '{}'));
    } catch (e) {
      cb(null);
    }
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/api/event' && req.method === 'POST') {
    return body(req, b => {
      event(b);
      res.writeHead(204).end();
    });
  }
  if (p === '/api/team-stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    const teamName = url.searchParams.get('team');
    const client = {
      res,
      teamId: teamName ? teamIdFor(teamName) : null
    };
    sendTeamState(client);
    teamClients.add(client);
    const iv = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    req.on('close', () => {
      teamClients.delete(client);
      clearInterval(iv);
    });
    return;
  }
  if (p === '/api/stream') {
    if (!admin(req, url)) return res.writeHead(401).end();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.write('data: ' + snap() + '\n\n');
    clients.add(res);
    const iv = setInterval(() => res.write('data: ' + snap() + '\n\n'), 10000);
    req.on('close', () => {
      clients.delete(res);
      clearInterval(iv);
    });
    return;
  }
  if (p === '/api/admin' && req.method === 'POST') {
    if (!admin(req, url)) return res.writeHead(401).end();
    return body(req, b => {
      if (!b) return res.writeHead(400).end();
      if (b.action === 'delete') delete teams[b.id];
      else if (b.action === 'clearhelp' && teams[b.id]) teams[b.id].help = false;
      else if (b.action === 'end') eventEnded = true;
      else if (b.action === 'reset') {
        teams = Object.create(null);
        eventEnded = false;
        winner = null;
      }
      save();
      push();
      pushTeams();
      res.writeHead(204).end();
    });
  }
  if (p === '/api/check') return res.writeHead(admin(req, url) ? 204 : 401).end();

  // static files: only index.html, admin.html and /assets/
  let f = p === '/' ? '/index.html' : p;
  try {
    f = decodeURIComponent(f);
  } catch (e) {
    return res.writeHead(400).end('Bad request');
  }
  const full = path.resolve(__dirname, '.' + f);
  const relative = path.relative(__dirname, full);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return res.writeHead(403).end();
  }
  if (!(relative === 'index.html' || relative === 'admin.html' || relative.startsWith('assets' + path.sep))) {
    return res.writeHead(404).end('Not found');
  }
  fs.readFile(full, (e, data) => {
    if (e) return res.writeHead(404).end('Not found');
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(full)] || 'application/octet-stream'
    });
    res.end(data);
  });
}).listen(PORT, () => {
  console.log('Teams:       http://localhost:' + PORT);
  console.log('Facilitator: http://localhost:' + PORT + '/admin.html');
  if (PASS === 'deadweight') console.log('WARNING: using the default admin password. Set ADMIN_PASSWORD.');
});
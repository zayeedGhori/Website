'use strict';

var SHEET_HEADERS = {
  Users: ['id', 'email', 'role', 'organizationId', 'active', 'createdAt'],
  Organizations: ['id', 'name', 'createdBy', 'createdAt'],
  Stories: ['id', 'slug', 'status', 'currentVersion', 'draftJson', 'createdAt', 'updatedAt'],
  StoryVersions: ['id', 'storyId', 'version', 'definitionJson', 'publishedAt'],
  Sessions: ['id', 'organizationId', 'storyId', 'storyVersion', 'facilitatorId', 'companyName',
    'joinTokenHash', 'accessCodeHash', 'status', 'scheduledStart', 'scheduledEnd', 'startedAt', 'endedAt', 'createdAt'],
  Teams: ['id', 'sessionId', 'name', 'normalizedName', 'progress', 'page', 'helpAt', 'createdAt',
    'lastSeenAt', 'submittedAt', 'membersJson', 'hintsJson', 'submissionJson'],
  Events: ['id', 'sessionId', 'teamId', 'memberId', 'type', 'dataJson', 'createdAt'],
  AuthSessions: ['tokenHash', 'kind', 'principalId', 'sessionId', 'expiresAt', 'createdAt']
};
var AUTH_TTL_HOURS = 12;

function include_(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function doGet(event) {
  var template = HtmlService.createTemplateFromFile('Index');
  template.view = String((event && event.parameter && event.parameter.view) || 'home');
  template.joinToken = String((event && event.parameter && event.parameter.join) || '');
  template.googleClientId = PropertiesService.getScriptProperties().getProperty('GOOGLE_CLIENT_ID') || '';
  template.assetBaseUrl = PropertiesService.getScriptProperties().getProperty('GITHUB_PAGES_ASSET_BASE') || '';
  template.webAppUrl = ScriptApp.getService().getUrl() || '';
  return template.evaluate()
    .setTitle('Dead Weight · Digital Mystery')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function getPublicConfig() {
  return {
    view: 'home',
    googleClientId: PropertiesService.getScriptProperties().getProperty('GOOGLE_CLIENT_ID') || '',
    webAppUrl: ScriptApp.getService().getUrl() || ''
  };
}

function setupPlatform() {
  var properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty('OWNER_EMAIL')) throw new Error('Set OWNER_EMAIL in project Script Properties first.');
  if (!properties.getProperty('GOOGLE_CLIENT_ID')) throw new Error('Set GOOGLE_CLIENT_ID in project Script Properties first.');
  var assetBase = String(properties.getProperty('GITHUB_PAGES_ASSET_BASE') || '').replace(/\/+$/, '');
  if (!/^https:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(assetBase)) {
    throw new Error('Set GITHUB_PAGES_ASSET_BASE to the HTTPS GitHub Pages base URL, without a trailing slash.');
  }
  var spreadsheetId = properties.getProperty('SPREADSHEET_ID');
  if (!spreadsheetId) {
    var spreadsheet = SpreadsheetApp.create('Dead Weight Activity Platform Data');
    spreadsheetId = spreadsheet.getId();
    properties.setProperty('SPREADSHEET_ID', spreadsheetId);
    Logger.log('Created private platform spreadsheet: ' + spreadsheet.getUrl());
  }
  properties.setProperty('GITHUB_PAGES_ASSET_BASE', assetBase);
  if (!properties.getProperty('APP_SECRET')) {
    properties.setProperty('APP_SECRET', Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid());
  }
  initializeSheets_();
  return {
    spreadsheetUrl: SpreadsheetApp.openById(spreadsheetId).getUrl(),
    message: 'Data sheets are ready. Keep the spreadsheet private and deploy the web app as the owner.'
  };
}

function seedDeadWeightStory() {
  var raw = PropertiesService.getScriptProperties().getProperty('DEAD_WEIGHT_STORY_JSON');
  if (!raw) throw new Error('Set DEAD_WEIGHT_STORY_JSON in Script Properties using the story JSON file.');
  var story = validateStory_(JSON.parse(raw));
  withLock_(function() {
    var rows = readRows_('Stories');
    var existing = rows.find(function(row) { return row.slug === 'dead-weight'; });
    if (existing) throw new Error('Dead Weight already exists; existing versions were not changed.');
    var now = new Date().toISOString();
    var id = uuid_();
    appendRow_('Stories', {
      id: id, slug: 'dead-weight', status: 'published', currentVersion: 1,
      draftJson: JSON.stringify(story), createdAt: now, updatedAt: now
    });
    appendRow_('StoryVersions', {
      id: uuid_(), storyId: id, version: 1, definitionJson: JSON.stringify(story), publishedAt: now
    });
  });
  return 'Published Dead Weight story version 1.';
}

function loginWithGoogle(idToken) {
  var identity = verifyGoogleIdentity_(idToken);
  var ownerEmail = normalizeEmail_(PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL'));
  var user = null;
  if (identity.email === ownerEmail) {
    user = { id: 'owner:' + ownerEmail, email: ownerEmail, role: 'owner', organizationId: '' };
  } else {
    user = readRows_('Users').find(function(row) {
      return normalizeEmail_(row.email) === identity.email &&
        row.active === 'true' && row.role === 'customer';
    }) || null;
  }
  if (!user) throw new Error('This Google account is not invited to the platform. Ask the owner for access.');
  var token = newToken_();
  var expiresAt = new Date(Date.now() + AUTH_TTL_HOURS * 60 * 60 * 1000).toISOString();
  withLock_(function() {
    appendRow_('AuthSessions', {
      tokenHash: hashSecret_(token), kind: user.role, principalId: user.id,
      sessionId: '', expiresAt: expiresAt, createdAt: new Date().toISOString()
    });
  });
  return {
    token: token,
    expiresAt: expiresAt,
    user: { id: user.id, email: identity.email, role: user.role, organizationId: user.organizationId || '' }
  };
}

function logout(token) {
  var session = authSession_(token, true);
  if (!session) return true;
  withLock_(function() { deleteRows_('AuthSessions', function(row) { return row.tokenHash === hashSecret_(token); }); });
  return true;
}

function ownerBootstrap(token) {
  var user = requireAuth_(token, ['owner']);
  return {
    user: { email: user.email, role: 'owner' },
    customers: readRows_('Users').filter(function(row) { return row.role === 'customer'; }).map(function(row) {
      var organization = findById_('Organizations', row.organizationId);
      return {
        id: row.id,
        email: row.email,
        active: row.active === 'true',
        organizationId: row.organizationId,
        organizationName: organization ? organization.name : ''
      };
    }),
    stories: readRows_('Stories').map(function(row) {
      return {
        id: row.id, slug: row.slug, status: row.status,
        currentVersion: Number(row.currentVersion) || 0,
        draft: parseJson_(row.draftJson, {}),
        published: findStoryVersion_(row.id, Number(row.currentVersion))
      };
    }),
    sessions: readRows_('Sessions').map(function(row) { return safeSession_(row, true); }),
    history: buildHistory_(function() { return true; })
  };
}

function ownerInviteFacilitator(token, payload) {
  var owner = requireAuth_(token, ['owner']);
  var email = normalizeEmail_(payload && payload.email);
  var organizationName = String(payload && payload.organizationName || '').trim().slice(0, 160);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !organizationName) {
    throw new Error('Enter a valid facilitator email and company name.');
  }
  return withLock_(function() {
    if (readRows_('Users').some(function(row) { return normalizeEmail_(row.email) === email; })) {
      throw new Error('A facilitator is already registered for that email.');
    }
    var organizationId = uuid_();
    var facilitatorId = uuid_();
    var now = new Date().toISOString();
    appendRow_('Organizations', {
      id: organizationId, name: organizationName, createdBy: owner.id, createdAt: now
    });
    appendRow_('Users', {
      id: facilitatorId, email: email, role: 'customer', organizationId: organizationId,
      active: true, createdAt: now
    });
    return { id: facilitatorId, organizationId: organizationId, email: email, organizationName: organizationName };
  });
}

function ownerDeleteCustomer(token, organizationId) {
  requireAuth_(token, ['owner']);
  return withLock_(function() {
    var users = readRows_('Users').filter(function(row) { return row.organizationId === organizationId; });
    var ids = users.map(function(row) { return row.id; });
    var sessions = readRows_('Sessions').filter(function(row) {
      return row.organizationId === organizationId || ids.indexOf(row.facilitatorId) >= 0;
    });
    var sessionIds = sessions.map(function(row) { return row.id; });
    deleteRows_('AuthSessions', function(row) {
      return ids.indexOf(row.principalId) >= 0 || sessionIds.indexOf(row.sessionId) >= 0;
    });
    deleteRows_('Events', function(row) { return sessionIds.indexOf(row.sessionId) >= 0; });
    deleteRows_('Teams', function(row) { return sessionIds.indexOf(row.sessionId) >= 0; });
    deleteRows_('Sessions', function(row) { return sessionIds.indexOf(row.id) >= 0; });
    deleteRows_('Users', function(row) { return row.organizationId === organizationId; });
    deleteRows_('Organizations', function(row) { return row.id === organizationId; });
    return true;
  });
}

function ownerSaveStory(token, payload) {
  var owner = requireAuth_(token, ['owner']);
  var story = validateStory_(payload && payload.story);
  var storyId = String(payload && payload.storyId || '');
  return withLock_(function() {
    var rows = readRows_('Stories');
    if (storyId) {
      var existing = rows.find(function(row) { return row.id === storyId; });
      if (!existing || existing.status === 'archived') throw new Error('Story not found or archived.');
      updateRow_('Stories', existing._row, {
        draftJson: JSON.stringify(story), updatedAt: new Date().toISOString()
      });
      return { id: existing.id, slug: existing.slug, status: existing.status, currentVersion: Number(existing.currentVersion) || 0 };
    }
    var slug = normalizeText_(story.identity.title).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    var now = new Date().toISOString();
    var created = {
      id: uuid_(), slug: (slug || 'story') + '-' + uuid_().slice(0, 6),
      status: 'draft', currentVersion: 0, draftJson: JSON.stringify(story),
      createdAt: now, updatedAt: now
    };
    appendRow_('Stories', created);
    return { id: created.id, slug: created.slug, status: created.status, currentVersion: 0 };
  });
}

function ownerPublishStory(token, storyId) {
  requireAuth_(token, ['owner']);
  return withLock_(function() {
    var row = findById_('Stories', storyId);
    if (!row || row.status === 'archived') throw new Error('Story not found or archived.');
    var definition = validateStory_(parseJson_(row.draftJson, null));
    var version = (Number(row.currentVersion) || 0) + 1;
    var now = new Date().toISOString();
    appendRow_('StoryVersions', {
      id: uuid_(), storyId: storyId, version: version,
      definitionJson: JSON.stringify(definition), publishedAt: now
    });
    updateRow_('Stories', row._row, {
      status: 'published', currentVersion: version, updatedAt: now
    });
    return { version: version };
  });
}

function ownerArchiveStory(token, storyId) {
  requireAuth_(token, ['owner']);
  return withLock_(function() {
    var row = findById_('Stories', storyId);
    if (!row) throw new Error('Story not found.');
    updateRow_('Stories', row._row, { status: 'archived', updatedAt: new Date().toISOString() });
    readRows_('Sessions').filter(function(session) {
      return session.storyId === storyId && ['active', 'scheduled'].indexOf(session.status) >= 0;
    }).forEach(function(session) {
      updateRow_('Sessions', session._row, {
        status: 'ended', endedAt: session.endedAt || new Date().toISOString()
      });
    });
    return true;
  });
}

function ownerCreateSession(token, payload) {
  requireAuth_(token, ['owner']);
  payload = payload || {};
  var organization = findById_('Organizations', String(payload.organizationId || ''));
  var facilitator = findById_('Users', String(payload.facilitatorId || ''));
  var story = findById_('Stories', String(payload.storyId || ''));
  if (!organization || !facilitator || facilitator.organizationId !== organization.id ||
      facilitator.role !== 'customer' || facilitator.active !== 'true') {
    throw new Error('Choose a customer and its active facilitator.');
  }
  if (!story || story.status !== 'published' || !(Number(story.currentVersion) > 0)) {
    throw new Error('Choose a published story.');
  }
  var companyName = String(payload.companyName || '').trim().slice(0, 160);
  var accessCode = String(payload.accessCode || '').trim().toUpperCase();
  if (!companyName) throw new Error('Enter the booking name.');
  if (!/^[A-Z0-9-]{6,32}$/.test(accessCode)) throw new Error('Access code must be 6-32 letters, numbers, or hyphens.');
  var start = payload.scheduledStart ? new Date(payload.scheduledStart) : null;
  var end = payload.scheduledEnd ? new Date(payload.scheduledEnd) : null;
  if ((start && isNaN(start.getTime())) || (end && isNaN(end.getTime())) ||
      (start && end && end <= start) || (end && !start && end <= new Date())) {
    throw new Error('Scheduled end must follow the start time.');
  }
  var joinToken = newToken_();
  var session = {
    id: uuid_(), organizationId: organization.id, storyId: story.id,
    storyVersion: Number(story.currentVersion), facilitatorId: facilitator.id,
    companyName: companyName, joinTokenHash: hashSecret_(joinToken),
    accessCodeHash: hashSecret_(accessCode),
    status: start && start > new Date() ? 'scheduled' : 'active',
    scheduledStart: start ? start.toISOString() : '',
    scheduledEnd: end ? end.toISOString() : '',
    startedAt: '', endedAt: '', createdAt: new Date().toISOString()
  };
  withLock_(function() { appendRow_('Sessions', session); });
  return {
    id: session.id,
    joinUrl: ScriptApp.getService().getUrl() + '?view=play&join=' + encodeURIComponent(joinToken),
    accessCode: accessCode
  };
}

function ownerDeleteSession(token, sessionId) {
  requireAuth_(token, ['owner']);
  return withLock_(function() { deleteSessionData_(sessionId); return true; });
}

function ownerImportLegacyData(token, jsonText) {
  requireAuth_(token, ['owner']);
  var saved;
  try { saved = JSON.parse(jsonText); } catch (error) { throw new Error('Legacy event data must be valid JSON.'); }
  var teams = saved && saved.teams && typeof saved.teams === 'object' ? saved.teams : saved;
  if (!teams || typeof teams !== 'object' || Array.isArray(teams)) throw new Error('Legacy team data was not found.');
  return withLock_(function() {
    var existing = readRows_('Sessions').find(function(session) { return session.companyName === 'Imported legacy history'; });
    if (existing) throw new Error('Legacy history has already been imported.');
    var story = readRows_('Stories').find(function(row) { return row.slug === 'dead-weight' && row.status !== 'archived'; });
    if (!story) throw new Error('Publish the Dead Weight story before importing history.');
    var ownerEmail = normalizeEmail_(PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL'));
    var ownerId = 'owner:' + ownerEmail;
    var orgId = uuid_();
    var now = new Date().toISOString();
    appendRow_('Organizations', { id: orgId, name: 'Imported legacy history', createdBy: ownerId, createdAt: now });
    var legacySession = {
      id: uuid_(), organizationId: orgId, storyId: story.id,
      storyVersion: Number(story.currentVersion), facilitatorId: ownerId,
      companyName: 'Imported legacy history', joinTokenHash: hashSecret_(newToken_()),
      accessCodeHash: hashSecret_(newToken_()), status: 'ended',
      scheduledStart: '', scheduledEnd: '', startedAt: '', endedAt: '', createdAt: now
    };
    appendRow_('Sessions', legacySession);
    Object.keys(teams).forEach(function(oldId) {
      var old = teams[oldId];
      if (!old || !String(old.name || '').trim()) return;
      var team = {
        id: uuid_(), sessionId: legacySession.id, name: String(old.name).slice(0, 80),
        normalizedName: normalizeText_(old.name), progress: Math.max(0, Math.min(12, Number(old.u) || 0)),
        page: String(old.page || 'home'), helpAt: old.help ? String(old.helpAt || old.last || now) : '',
        createdAt: String(old.first || now), lastSeenAt: String(old.last || old.first || now),
        submittedAt: old.sub && old.sub.t ? new Date(Number(old.sub.t)).toISOString() : '',
        membersJson: JSON.stringify(old.members || []), hintsJson: JSON.stringify(old.hints || []),
        submissionJson: JSON.stringify(old.sub || null)
      };
      appendRow_('Teams', team);
    });
    return { importedTeams: Object.keys(teams).length, sessionId: legacySession.id };
  });
}

function facilitatorSessions(token) {
  var user = requireAuth_(token, ['owner', 'customer']);
  return readRows_('Sessions').filter(function(row) {
    return user.role === 'owner' || row.facilitatorId === user.id;
  }).map(function(row) { return safeSession_(row, true); });
}

function facilitatorSnapshot(token, sessionId) {
  var user = requireAuth_(token, ['owner', 'customer']);
  var session = requireSessionAccess_(user, sessionId, false);
  expireSessionIfNeeded_(session);
  session = findById_('Sessions', sessionId);
  return buildSnapshot_(session);
}

function facilitatorEndSession(token, sessionId) {
  var user = requireAuth_(token, ['owner', 'customer']);
  requireSessionAccess_(user, sessionId, true);
  return withLock_(function() {
    var session = findById_('Sessions', sessionId);
    if (!session) throw new Error('Session not found.');
    if (session.status !== 'ended') {
      updateRow_('Sessions', session._row, { status: 'ended', endedAt: session.endedAt || new Date().toISOString() });
    }
    return true;
  });
}

function facilitatorClearHelp(token, sessionId, teamId) {
  var user = requireAuth_(token, ['owner', 'customer']);
  requireSessionAccess_(user, sessionId, true);
  return withLock_(function() {
    var team = findById_('Teams', teamId);
    if (!team || team.sessionId !== sessionId) throw new Error('Team not found.');
    updateRow_('Teams', team._row, { helpAt: '' });
    return true;
  });
}

function facilitatorHistory(token) {
  var user = requireAuth_(token, ['owner', 'customer']);
  return buildHistory_(function(session) {
    return user.role === 'owner' || session.facilitatorId === user.id;
  });
}

function teamBootstrap(joinToken) {
  var session = findByHash_('Sessions', 'joinTokenHash', hashSecret_(joinToken));
  if (!session) throw new Error('This session link is invalid.');
  expireSessionIfNeeded_(session);
  session = findById_('Sessions', session.id);
  assertPlayable_(session);
  var story = findStoryVersion_(session.storyId, Number(session.storyVersion));
  return {
    companyName: session.companyName,
    story: publicStory_(story, { progress: 0 }),
    roles: story.roles,
    teamToken: ''
  };
}

function teamJoin(joinToken, accessCode, teamName, playerName, role) {
  var session = findByHash_('Sessions', 'joinTokenHash', hashSecret_(joinToken));
  if (!session) throw new Error('This session link is invalid.');
  expireSessionIfNeeded_(session);
  session = findById_('Sessions', session.id);
  assertPlayable_(session);
  var attemptKey = 'join:' + session.id + ':' + hashSecret_(Session.getTemporaryActiveUserKey());
  var cachedAttempts = Number(CacheService.getScriptCache().get(attemptKey)) || 0;
  if (cachedAttempts >= 10) throw new Error('Too many access-code attempts. Wait 15 minutes and try again.');
  if (hashSecret_(String(accessCode || '').trim().toUpperCase()) !== session.accessCodeHash) {
    CacheService.getScriptCache().put(attemptKey, String(cachedAttempts + 1), 900);
    throw new Error('The session access code is incorrect.');
  }
  CacheService.getScriptCache().remove(attemptKey);
  var story = findStoryVersion_(session.storyId, Number(session.storyVersion));
  if (story.roles.indexOf(role) < 0) throw new Error('Choose a listed team role.');
  teamName = String(teamName || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  playerName = String(playerName || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!teamName || !playerName) throw new Error('Enter a team name and your name.');
  var teamToken = newToken_();
  var team = withLock_(function() {
    var currentSession = findById_('Sessions', session.id);
    assertPlayable_(currentSession);
    if (hashSecret_(String(accessCode || '').trim().toUpperCase()) !== currentSession.accessCodeHash) {
      throw new Error('The session access code is incorrect.');
    }
    var existing = readRows_('Teams').find(function(row) {
      return row.sessionId === session.id && row.normalizedName === normalizeText_(teamName);
    });
    var now = new Date().toISOString();
    var member = { id: uuid_(), name: playerName, role: role };
    var members = existing ? parseJson_(existing.membersJson, []) : [];
    members.push(member);
    var row;
    if (existing) {
      row = updateRow_('Teams', existing._row, {
        membersJson: JSON.stringify(members), lastSeenAt: now
      });
    } else {
      row = {
        id: uuid_(), sessionId: session.id, name: teamName,
        normalizedName: normalizeText_(teamName), progress: 0, page: 'home',
        helpAt: '', createdAt: now, lastSeenAt: now, submittedAt: '',
        membersJson: JSON.stringify([member]), hintsJson: '[]', submissionJson: ''
      };
      appendRow_('Teams', row);
    }
    appendRow_('AuthSessions', {
      tokenHash: hashSecret_(teamToken), kind: 'team', principalId: member.id,
      sessionId: session.id, expiresAt: new Date(Date.now() + AUTH_TTL_HOURS * 3600000).toISOString(),
      createdAt: now
    });
    if (!session.startedAt) updateRow_('Sessions', session._row, {
      status: 'active', startedAt: now
    });
    return { id: row.id, sessionId: session.id, name: row.name, progress: Number(row.progress) || 0,
      playerName: playerName, role: role };
  });
  return { token: teamToken, team: team, story: publicStory_(story, { progress: team.progress }) };
}

function teamState(token, joinToken) {
  var context = requireTeam_(token, joinToken);
  var session = findById_('Sessions', context.sessionId);
  expireSessionIfNeeded_(session);
  session = findById_('Sessions', context.sessionId);
  var storyRecord = findById_('Stories', session.storyId);
  if (!storyRecord || storyRecord.status === 'archived') throw new Error('This story has been archived. Contact your facilitator.');
  var story = findStoryVersion_(session.storyId, Number(session.storyVersion));
  var team = findById_('Teams', context.teamId);
  if (!team) throw new Error('Team not found.');
  var ended = session.status === 'ended';
  var submission = parseJson_(team.submissionJson, null);
  return {
    team: { id: team.id, name: team.name, progress: Number(team.progress) || 0, page: team.page },
    eventEnded: ended,
    storyArchived: false,
    submission: submission,
    story: publicStory_(story, { progress: Number(team.progress) || 0, solution: ended || !!submission })
  };
}

function teamSnapshot(token, joinToken) {
  return teamState(token, joinToken);
}

function teamEvent(token, joinToken, payload) {
  var context = requireTeam_(token, joinToken);
  var session = findById_('Sessions', context.sessionId);
  expireSessionIfNeeded_(session);
  session = findById_('Sessions', context.sessionId);
  assertPlayable_(session);
  var story = findStoryVersion_(session.storyId, Number(session.storyVersion));
  var result = withLock_(function() {
    session = findById_('Sessions', context.sessionId);
    if (session && session.scheduledEnd && new Date(session.scheduledEnd).getTime() <= Date.now() &&
        session.status !== 'ended') {
      updateRow_('Sessions', session._row, { status: 'ended', endedAt: session.scheduledEnd });
      throw new Error('This session has ended.');
    }
    assertPlayable_(session);
    var team = findById_('Teams', context.teamId);
    if (!team) throw new Error('Team not found.');
    var now = new Date().toISOString();
    var eventType = String(payload && payload.type || '');
    var data = {};
    if (eventType === 'ping' || eventType === 'page') {
      var page = String(payload.page || team.page || 'home').slice(0, 40);
      updateRow_('Teams', team._row, { page: page, lastSeenAt: now });
      data.page = page;
    } else if (eventType === 'unlock') {
      var stationNumber = Number(payload.station);
      var station = story.stations[stationNumber - 1];
      if (!station || stationNumber > Number(team.progress) + 1) throw new Error('Complete the previous station first.');
      if (stationNumber > Number(team.progress) &&
          normalizeText_(payload.code) !== normalizeText_(station.unlockCode)) {
        throw new Error('The station code is incorrect.');
      }
      if (stationNumber > Number(team.progress)) {
        updateRow_('Teams', team._row, { progress: stationNumber, lastSeenAt: now });
      }
      data.station = stationNumber;
    } else if (eventType === 'hint') {
      var hintStation = Number(payload.station);
      var hintIndex = Number(payload.hintIndex);
      var hints = story.stations[hintStation - 1] && story.stations[hintStation - 1].hints;
      if (!hints || hintIndex < 0 || hintIndex >= hints.length) throw new Error('That hint is not available.');
      var priorHints = parseJson_(team.hintsJson, []);
      priorHints.push({ station: hintStation, hint: hints[hintIndex], at: now });
      updateRow_('Teams', team._row, { hintsJson: JSON.stringify(priorHints), lastSeenAt: now });
      data.station = hintStation;
      data.hint = hints[hintIndex];
    } else if (eventType === 'help') {
      updateRow_('Teams', team._row, { helpAt: now, lastSeenAt: now });
    } else if (eventType === 'submit') {
      if (Number(team.progress) < story.stations.length) throw new Error('Complete all stations before submitting.');
      if (team.submittedAt) throw new Error('This team has already submitted.');
      var submission = scoreSubmission_(story, payload || {});
      updateRow_('Teams', team._row, {
        submittedAt: now, lastSeenAt: now, submissionJson: JSON.stringify(submission)
      });
      data.accused = submission.accused;
      data.score = submission.score;
    } else {
      throw new Error('Unsupported team action.');
    }
    appendRow_('Events', {
      id: uuid_(), sessionId: session.id, teamId: team.id, memberId: context.principalId,
      type: eventType, dataJson: JSON.stringify(data), createdAt: now
    });
    return true;
  });
  return result;
}

function getSessionSnapshot_(session) {
  var storyRecord = findById_('Stories', session.storyId);
  var definition = findStoryVersion_(session.storyId, Number(session.storyVersion));
  var organization = findById_('Organizations', session.organizationId);
  var users = readRows_('Users');
  var facilitator = users.find(function(user) { return user.id === session.facilitatorId; });
  var teams = readRows_('Teams').filter(function(team) { return team.sessionId === session.id; }).map(function(team) {
    var events = readRows_('Events').filter(function(event) { return event.teamId === team.id; });
    return {
      id: team.id, name: team.name, progress: Number(team.progress) || 0, page: team.page,
      helpAt: team.helpAt, createdAt: team.createdAt, lastSeenAt: team.lastSeenAt,
      submittedAt: team.submittedAt, members: parseJson_(team.membersJson, []),
      hints: parseJson_(team.hintsJson, []), submission: parseJson_(team.submissionJson, null),
      unlocks: events.filter(function(event) { return event.type === 'unlock'; })
        .map(function(event) { return parseJson_(event.dataJson, {}); })
    };
  });
  var ended = session.status === 'ended' || storyRecord.status === 'archived';
  return {
    session: safeSession_(session, true),
    organizationName: organization ? organization.name : '',
    facilitatorEmail: facilitator ? facilitator.email : '',
    eventEnded: ended,
    now: new Date().toISOString(),
    killer: definition.answer.killer,
    definition: definition,
    teams: teams
  };
}

function buildSnapshot_(session) {
  return getSessionSnapshot_(session);
}

function buildHistory_(predicate) {
  var teams = readRows_('Teams');
  var organizations = readRows_('Organizations');
  return readRows_('Sessions').filter(predicate).map(function(session) {
    var linked = teams.filter(function(team) { return team.sessionId === session.id; });
    var organization = organizations.find(function(item) { return item.id === session.organizationId; });
    var durations = session.startedAt && session.endedAt
      ? Math.max(0, (new Date(session.endedAt) - new Date(session.startedAt)) / 60000)
      : null;
    var completed = linked.filter(function(team) { return !!team.submittedAt; }).length;
    return {
      id: session.id,
      companyName: session.companyName,
      organizationName: organization ? organization.name : '',
      storyId: session.storyId,
      storyVersion: Number(session.storyVersion),
      status: session.status,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      plays: linked.length,
      completed: completed,
      incomplete: linked.length - completed,
      durationMinutes: durations
    };
  });
}

function requireAuth_(token, roles) {
  var auth = authSession_(token, false);
  if (!auth || auth.kind === 'team') throw new Error('Sign in with your Google account to continue.');
  var ownerEmail = normalizeEmail_(PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL'));
  var user;
  if (auth.kind === 'owner') {
    user = { id: auth.principalId, email: ownerEmail, role: 'owner', organizationId: '' };
  } else {
    user = findById_('Users', auth.principalId);
    if (!user || user.active !== 'true') throw new Error('This account is no longer active.');
    user.role = 'customer';
  }
  if (roles.indexOf(user.role) < 0) throw new Error('You do not have permission to perform this action.');
  return user;
}

function requireTeam_(token, joinToken) {
  var auth = authSession_(token, false);
  if (!auth || auth.kind !== 'team') throw new Error('Join the session to continue.');
  var session = findById_('Sessions', auth.sessionId);
  if (!session || session.joinTokenHash !== hashSecret_(joinToken)) throw new Error('This team link is invalid.');
  var team = readRows_('Teams').find(function(row) {
    return row.sessionId === session.id && parseJson_(row.membersJson, []).some(function(member) {
      return member.id === auth.principalId;
    });
  });
  if (!team) throw new Error('Team membership is no longer active.');
  return { principalId: auth.principalId, sessionId: session.id, teamId: team.id };
}

function requireSessionAccess_(user, sessionId, requirePlayable) {
  var session = findById_('Sessions', sessionId);
  if (!session) throw new Error('Session not found.');
  if (user.role === 'customer' && session.facilitatorId !== user.id) {
    throw new Error('This session is not assigned to your account.');
  }
  var story = findById_('Stories', session.storyId);
  if (requirePlayable && (session.status === 'ended' || story.status === 'archived')) {
    throw new Error('This session is closed and available as read-only history.');
  }
  return session;
}

function authSession_(token, allowExpired) {
  if (!token || String(token).length < 20) return null;
  var hash = hashSecret_(token);
  var row = readRows_('AuthSessions').find(function(item) { return item.tokenHash === hash; });
  if (!row) return null;
  if (!allowExpired && new Date(row.expiresAt).getTime() <= Date.now()) return null;
  return row;
}

function verifyGoogleIdentity_(idToken) {
  if (!idToken || String(idToken).length > 10000) throw new Error('Google sign-in did not provide a valid identity token.');
  var clientId = PropertiesService.getScriptProperties().getProperty('GOOGLE_CLIENT_ID');
  if (!clientId) throw new Error('Google sign-in has not been configured.');
  var response = UrlFetchApp.fetch(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
    { muteHttpExceptions: true, followRedirects: false }
  );
  if (response.getResponseCode() !== 200) throw new Error('Google sign-in could not be verified. Please try again.');
  var claims = JSON.parse(response.getContentText());
  var expiry = Number(claims.exp) * 1000;
  if (claims.aud !== clientId || !claims.email || claims.email_verified !== 'true' ||
      !expiry || expiry <= Date.now() || !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) {
    throw new Error('Google sign-in token is invalid or expired.');
  }
  return { email: normalizeEmail_(claims.email) };
}

function expireSessionIfNeeded_(session) {
  if (session && session.scheduledEnd && new Date(session.scheduledEnd).getTime() <= Date.now() &&
      session.status !== 'ended') {
    withLock_(function() {
      var current = findById_('Sessions', session.id);
      if (current && current.status !== 'ended') {
        updateRow_('Sessions', current._row, {
          status: 'ended', endedAt: current.endedAt || current.scheduledEnd
        });
      }
    });
  }
}

function assertPlayable_(session) {
  var story = session && findById_('Stories', session.storyId);
  if (!session || !story || story.status === 'archived') throw new Error('This story has been archived.');
  if (session.status === 'ended') throw new Error('This session has ended.');
  if (session.scheduledStart && new Date(session.scheduledStart).getTime() > Date.now()) {
    throw new Error('This session has not started yet.');
  }
  if (session.scheduledEnd && new Date(session.scheduledEnd).getTime() <= Date.now()) {
    throw new Error('This session has ended.');
  }
}

function safeSession_(session, includeOrganization) {
  var output = {
    id: session.id,
    organizationId: session.organizationId,
    storyId: session.storyId,
    storyVersion: Number(session.storyVersion),
    facilitatorId: session.facilitatorId,
    companyName: session.companyName,
    status: session.status,
    scheduledStart: session.scheduledStart,
    scheduledEnd: session.scheduledEnd,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    createdAt: session.createdAt
  };
  if (includeOrganization) {
    var organization = findById_('Organizations', session.organizationId);
    var story = findById_('Stories', session.storyId);
    output.organizationName = organization ? organization.name : '';
    output.storySlug = story ? story.slug : '';
    output.storyStatus = story ? story.status : 'archived';
  }
  return output;
}

function findStoryVersion_(storyId, version) {
  var row = readRows_('StoryVersions').find(function(item) {
    return item.storyId === storyId && Number(item.version) === Number(version);
  });
  if (!row) throw new Error('The published story version could not be found.');
  return parseJson_(row.definitionJson, null);
}

function deleteSessionData_(sessionId) {
  deleteRows_('Events', function(row) { return row.sessionId === sessionId; });
  deleteRows_('Teams', function(row) { return row.sessionId === sessionId; });
  deleteRows_('AuthSessions', function(row) { return row.sessionId === sessionId; });
  deleteRows_('Sessions', function(row) { return row.id === sessionId; });
}

function initializeSheets_() {
  var spreadsheet = spreadsheet_();
  Object.keys(SHEET_HEADERS).forEach(function(name) {
    var sheet = spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name);
    var headers = SHEET_HEADERS[name];
    if (!sheet.getLastRow()) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    var actual = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map(String);
    if (actual.join('|') !== headers.join('|')) throw new Error('Unexpected columns in the ' + name + ' sheet.');
    sheet.setFrozenRows(1);
  });
}

function spreadsheet_() {
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) throw new Error('Run setupPlatform from the Apps Script editor first.');
  return SpreadsheetApp.openById(id);
}

function readRows_(sheetName) {
  var sheet = spreadsheet_().getSheetByName(sheetName);
  if (!sheet) throw new Error('Platform sheet is missing: ' + sheetName + '. Run setupPlatform.');
  var headers = SHEET_HEADERS[sheetName];
  if (sheet.getLastRow() < 2) return [];
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getValues();
  return values.map(function(row, index) {
    var object = { _row: index + 2 };
    headers.forEach(function(header, column) {
      var value = row[column];
      object[header] = value instanceof Date ? value.toISOString() : String(value == null ? '' : value);
    });
    return object;
  }).filter(function(row) { return headers.some(function(header) { return row[header] !== ''; }); });
}

function appendRow_(sheetName, object) {
  var sheet = spreadsheet_().getSheetByName(sheetName);
  if (!sheet) throw new Error('Platform sheet is missing: ' + sheetName + '. Run setupPlatform.');
  var headers = SHEET_HEADERS[sheetName];
  sheet.appendRow(headers.map(function(header) {
    return safeSheetValue_(object[header]);
  }));
  return object;
}

function updateRow_(sheetName, rowNumber, updates) {
  var sheet = spreadsheet_().getSheetByName(sheetName);
  var headers = SHEET_HEADERS[sheetName];
  var range = sheet.getRange(rowNumber, 1, 1, headers.length);
  var values = range.getValues()[0];
  headers.forEach(function(header, index) {
    if (Object.prototype.hasOwnProperty.call(updates, header)) values[index] = safeSheetValue_(updates[header]);
  });
  range.setValues([values]);
  return Object.assign({}, updates, { _row: rowNumber });
}

function safeSheetValue_(value) {
  if (typeof value !== 'string') return value == null ? '' : value;
  return /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
}

function deleteRows_(sheetName, predicate) {
  var sheet = spreadsheet_().getSheetByName(sheetName);
  var rows = readRows_(sheetName).filter(predicate).map(function(row) { return row._row; }).sort(function(a, b) { return b - a; });
  rows.forEach(function(rowNumber) { sheet.deleteRow(rowNumber); });
}

function findById_(sheetName, id) {
  return readRows_(sheetName).find(function(row) { return row.id === id; }) || null;
}

function findByHash_(sheetName, field, hash) {
  return readRows_(sheetName).find(function(row) { return row[field] === hash; }) || null;
}

function withLock_(callback) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return callback(); } finally { lock.releaseLock(); }
}

function hashSecret_(value) {
  var secret = PropertiesService.getScriptProperties().getProperty('APP_SECRET');
  if (!secret) throw new Error('APP_SECRET is missing. Run setupPlatform first.');
  return Utilities.base64EncodeWebSafe(
    Utilities.computeHmacSha256Signature(String(value || ''), secret)
  ).replace(/=+$/g, '');
}

function newToken_() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '');
}

function uuid_() { return Utilities.getUuid(); }
function normalizeEmail_(email) { return String(email || '').trim().toLowerCase(); }
function parseJson_(value, fallback) {
  try { return JSON.parse(value || ''); } catch (error) { return fallback; }
}

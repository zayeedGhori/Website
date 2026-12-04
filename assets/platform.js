'use strict';

(() => {
  const $ = selector => document.querySelector(selector);
  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  let csrfToken = '';
  let currentUser = null;
  let currentStoryId = null;
  let customers = [];
  let stories = [];
  let sessions = [];
  let selectedSession = '';
  let selectedSnapshot = null;
  let eventSource = null;

  async function request(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (options.method && options.method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || 'The request failed (HTTP ' + response.status + ').');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function deleteCustomer(organizationId) {
    const customer = customers.find(item => item.organization_id === organizationId);
    if (!customer || !confirm('Permanently delete ' + customer.organization_name +
        ', its facilitator account, all assigned sessions, and all team results? This cannot be undone.')) return;
    try {
      await request('/api/owner/customers/' + encodeURIComponent(organizationId), { method: 'DELETE' });
      await loadOwner();
    } catch (error) {
      alert(error.message);
    }
  }

  async function deleteSession(sessionId) {
    const session = sessions.find(item => item.id === sessionId);
    if (!session || !confirm('Permanently delete session "' + session.company_name +
        '" and all teams, submissions, and history? This cannot be undone.')) return;
    try {
      await request('/api/owner/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' });
      await loadOwner();
    } catch (error) {
      alert(error.message);
    }
  }

  function showLogin() {
    $('#login-panel').hidden = false;
    $('#password-panel').hidden = true;
    const ownerApp = $('#owner-app');
    const facilitatorApp = $('#facilitator-app');
    if (ownerApp) ownerApp.hidden = true;
    if (facilitatorApp) facilitatorApp.hidden = true;
  }

  function showPasswordChange() {
    $('#login-panel').hidden = true;
    $('#password-panel').hidden = false;
    const ownerApp = $('#owner-app');
    const facilitatorApp = $('#facilitator-app');
    if (ownerApp) ownerApp.hidden = true;
    if (facilitatorApp) facilitatorApp.hidden = true;
  }

  async function handleLogin(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    $('#login-error').textContent = '';
    try {
      const result = await request('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: form.get('email'), password: form.get('password') })
      });
      $('#customers').addEventListener('click', event => {
        if (event.target.dataset.deleteCustomer) deleteCustomer(event.target.dataset.deleteCustomer);
      });
      $('#sessions').addEventListener('click', event => {
        if (event.target.dataset.deleteSession) deleteSession(event.target.dataset.deleteSession);
      });
      csrfToken = result.csrfToken;
      currentUser = result.user;
      await routeUser();
    } catch (error) {
      $('#login-error').textContent = error.message;
    }
  }

  async function changePassword(event) {
    event.preventDefault();
    $('#password-error').textContent = '';
    const form = new FormData(event.currentTarget);
    try {
      await request('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ password: form.get('password') })
      });
      currentUser.mustChangePassword = false;
      await routeUser();
    } catch (error) {
      $('#password-error').textContent = error.message;
    }
  }

  async function signOut() {
    try {
      await request('/api/auth/logout', { method: 'POST' });
    } finally {
      csrfToken = '';
      currentUser = null;
      if (eventSource) eventSource.close();
      showLogin();
    }
  }

  async function routeUser() {
    if (!currentUser) return showLogin();
    if (currentUser.mustChangePassword) return showPasswordChange();
    const path = location.pathname;
    if (path === '/owner.html' && currentUser.role !== 'owner') {
      location.replace('/facilitator.html');
      return;
    }
    if (path === '/facilitator.html' && !['owner', 'customer'].includes(currentUser.role)) {
      throw new Error('This account cannot open the facilitator portal.');
    }
    $('#login-panel').hidden = true;
    $('#password-panel').hidden = true;
    $('#identity').textContent = currentUser.email + ' · ' + currentUser.role;
    if (path === '/owner.html') {
      $('#owner-app').hidden = false;
      await loadOwner();
    } else {
      $('#facilitator-app').hidden = false;
      await loadFacilitator();
    }
  }

  const dateText = value => value ? new Date(value).toLocaleString() : '—';
  const cell = value => '<td>' + escapeHtml(value) + '</td>';
  const table = (headers, rows) => rows.length
    ? '<div class="table-wrap"><table><thead><tr>' + headers.map(head => '<th>' + escapeHtml(head) + '</th>').join('') +
      '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>'
    : '<p class="muted">No records yet.</p>';

  async function loadOwner() {
    const [customerResult, storyResult, sessionResult, historyResult] = await Promise.all([
      request('/api/owner/customers'),
      request('/api/owner/stories'),
      request('/api/owner/sessions'),
      request('/api/owner/history')
    ]);
    customers = customerResult.customers;
    stories = storyResult.stories;
    sessions = sessionResult.sessions;
    renderCustomers();
    renderStories();
    renderSessionOptions();
    renderSessions();
    renderHistory(historyResult.history);
  }

  function renderCustomers() {
    $('#customers').innerHTML = table(['Company', 'Facilitator', 'Account created', 'Account data'],
      customers.map(customer => '<tr data-customer="' + escapeHtml(customer.organization_id) + '">' +
        cell(customer.organization_name) +
        cell(customer.email) +
        cell(dateText(customer.created_at)) +
        '<td><button class="danger" data-delete-customer="' + escapeHtml(customer.organization_id) +
        '">Delete account and data</button></td>' +
        '</tr>'));
    const organizationSelect = $('#session-form [name="organizationId"]');
    const facilitatorSelect = $('#session-form [name="facilitatorId"]');
    const currentOrganization = organizationSelect.value;
    organizationSelect.innerHTML = '<option value="">Choose a company</option>' +
      [...new Map(customers.map(customer => [customer.organization_id, customer.organization_name])).entries()]
        .map(([id, name]) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(name) + '</option>').join('');
    if (customers.some(customer => customer.organization_id === currentOrganization)) {
      organizationSelect.value = currentOrganization;
    }
    renderFacilitatorOptions();
  }

  function renderFacilitatorOptions() {
    const organizationId = $('#session-form [name="organizationId"]').value;
    $('#session-form [name="facilitatorId"]').innerHTML = '<option value="">Choose a facilitator</option>' +
      customers.filter(customer => customer.organization_id === organizationId)
        .map(customer => '<option value="' + escapeHtml(customer.user_id) + '">' + escapeHtml(customer.email) + '</option>').join('');
  }

  function renderStories() {
    $('#stories').innerHTML = table(['Story', 'Status', 'Published version', 'Actions'],
      stories.map(story => {
        const title = story.draft_definition?.identity?.title || story.slug;
        const actions = '<div class="action-row">' +
          '<button class="secondary" data-edit-story="' + escapeHtml(story.id) + '">Edit draft</button>' +
          (story.status !== 'archived' ? '<button data-publish-story="' + escapeHtml(story.id) + '">Publish new version</button>' : '') +
          (story.status !== 'archived' ? '<button class="danger" data-archive-story="' + escapeHtml(story.id) + '">Archive</button>' : '') +
          '</div>';
        return '<tr>' + cell(title) + cell(story.status) + cell(story.current_version || 'Draft only') + '<td>' + actions + '</td></tr>';
      }));
    const storySelect = $('#session-form [name="storyId"]');
    const selected = storySelect.value;
    storySelect.innerHTML = '<option value="">Choose a published story</option>' +
      stories.filter(story => story.status === 'published' && story.current_version)
        .map(story => '<option value="' + escapeHtml(story.id) + '">' +
          escapeHtml(story.draft_definition.identity.title) + ' · v' + story.current_version + '</option>').join('');
    if (stories.some(story => story.id === selected && story.status === 'published')) storySelect.value = selected;
  }

  function renderSessions() {
    $('#sessions').innerHTML = table(['Booking', 'Company', 'Story version', 'Status', 'Schedule', 'Data'],
      sessions.map(session => '<tr>' + cell(session.company_name) + cell(session.organization_name) +
        cell(session.story_slug + ' · v' + session.story_version) + cell(session.status) +
        cell(dateText(session.scheduled_start) + ' – ' + dateText(session.scheduled_end)) +
        '<td><button class="danger" data-delete-session="' + escapeHtml(session.id) +
        '">Delete session and results</button></td></tr>'));
  }

  function renderHistory(history) {
    $('#history').innerHTML = table(['Company', 'Story', 'Plays', 'Completed', 'Incomplete', 'Avg. duration'],
      history.map(item => '<tr>' + cell(item.organization_name) + cell(item.story_slug + ' · v' + item.story_version) +
        cell(item.plays) + cell(item.completed) + cell(item.incomplete) +
        cell(item.duration_minutes == null ? '—' : item.duration_minutes + ' minutes') + '</tr>'));
  }

  function blankStory() {
    return {
      schemaVersion: 1,
      identity: {
        title: 'New mystery',
        subtitle: 'A team mystery activity',
        description: 'Introduce the story to players.',
        logo: '/assets/Nerdy%20Nutrition%20Logo.jpg',
        mapImage: ''
      },
      roles: ['Timekeeper', 'Note Taker', 'Lead Detective', 'Clue Tracker'],
      feedbackUrl: '',
      supportEmail: '',
      briefing: { videoId: '', description: 'Set the scene for players.', details: 'Add the case briefing.' },
      suspects: [
        { name: 'Suspect One', description: 'Describe this suspect.' },
        { name: 'Suspect Two', description: 'Describe this suspect.' }
      ],
      stations: [{
        id: 'station-1',
        room: 'Station 1',
        activity: 'Activity',
        instructions: 'Describe the activity.',
        unlockCode: 'CODE1',
        clue: 'Add the clue revealed at this station.',
        videoId: '',
        mapPosition: { x: 50, y: 50 },
        hints: ['First hint', 'Second hint']
      }],
      answer: {
        killer: 'Suspect One',
        evidence: [{ label: 'Evidence item', isReal: true }],
        motivePrompt: 'Explain the motive and method.'
      },
      debrief: {
        videoId: '',
        solution: 'Explain the solution.',
        realEvidence: 'List the real evidence.',
        redHerrings: 'List the red herrings.',
        wrapUp: 'Add the closing discussion.'
      }
    };
  }

  function openStoryEditor(story) {
    currentStoryId = story ? story.id : null;
    const definition = story ? story.draft_definition : blankStory();
    $('#story-editor-title').textContent = story ? 'Edit ' + definition.identity.title : 'Create story draft';
    const values = {
      title: definition.identity.title,
      subtitle: definition.identity.subtitle,
      description: definition.identity.description,
      logo: definition.identity.logo || '',
      mapImage: definition.identity.mapImage || '',
      roles: definition.roles.join('\n'),
      briefingVideo: definition.briefing.videoId || '',
      briefingDescription: definition.briefing.description,
      briefingDetails: definition.briefing.details,
      suspects: definition.suspects.map(suspect => suspect.name + ' | ' + suspect.description).join('\n'),
      killer: definition.answer.killer,
      motivePrompt: definition.answer.motivePrompt,
      evidence: definition.answer.evidence.map(item =>
        item.label + ' | ' + (item.isReal ? 'real' : 'red-herring')).join('\n'),
      debriefVideo: definition.debrief.videoId || '',
      solution: definition.debrief.solution,
      realEvidence: definition.debrief.realEvidence,
      redHerrings: definition.debrief.redHerrings,
      wrapUp: definition.debrief.wrapUp,
      feedbackUrl: definition.feedbackUrl || '',
      supportEmail: definition.supportEmail || ''
    };
    Object.entries(values).forEach(([name, value]) => {
      $('#story-editor-form [name="' + name + '"]').value = value;
    });
    renderStationEditor(definition.stations);
    $('#story-message').textContent = '';
    $('#story-preview').hidden = true;
    $('#story-editor').hidden = false;
    $('#story-editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function stationCard(station, index) {
    const position = station.mapPosition || { x: 50, y: 50 };
    return '<section class="station-editor-block" data-station-id="' + escapeHtml(station.id || ('station-' + (index + 1))) + '">' +
      '<div class="toolbar"><h3>Station ' + (index + 1) + '</h3><div class="action-row">' +
      '<button type="button" class="secondary" data-move-station="up">Move up</button>' +
      '<button type="button" class="secondary" data-move-station="down">Move down</button>' +
      '<button type="button" class="danger" data-remove-station>Remove</button></div></div>' +
      '<div class="form-grid">' +
      '<label>Location<input data-field="room" value="' + escapeHtml(station.room) + '" required></label>' +
      '<label>Activity<input data-field="activity" value="' + escapeHtml(station.activity) + '" required></label>' +
      '<label>Station code<input data-field="unlockCode" value="' + escapeHtml(station.unlockCode) + '" required></label>' +
      '<label>YouTube video ID<input data-field="videoId" value="' + escapeHtml(station.videoId || '') + '"></label>' +
      '<label>Instructions<textarea data-field="instructions" rows="4" required>' + escapeHtml(station.instructions) + '</textarea></label>' +
      '<label>Clue revealed after code<textarea data-field="clue" rows="5" required>' + escapeHtml(station.clue) + '</textarea></label>' +
      '<label>Hints (one per line)<textarea data-field="hints" rows="4">' + escapeHtml((station.hints || []).join('\n')) + '</textarea></label>' +
      '<label>Map marker X (0-100)<input data-field="x" type="number" min="0" max="100" step="0.1" value="' + Number(position.x) + '"></label>' +
      '<label>Map marker Y (0-100)<input data-field="y" type="number" min="0" max="100" step="0.1" value="' + Number(position.y) + '"></label>' +
      '</div></section>';
  }

  function renderStationEditor(stations) {
    $('#station-editor').innerHTML = stations.map((station, index) => stationCard(station, index)).join('');
  }

  function addStation() {
    const container = $('#station-editor');
    const count = container.querySelectorAll('.station-editor-block').length;
    if (count >= 12) {
      $('#story-message').textContent = 'A story can have at most 12 stations.';
      return;
    }
    const station = {
      id: 'station-' + (count + 1),
      room: 'Station ' + (count + 1),
      activity: '',
      instructions: '',
      unlockCode: 'CODE' + (count + 1),
      clue: '',
      videoId: '',
      mapPosition: { x: 50, y: 50 },
      hints: []
    };
    container.insertAdjacentHTML('beforeend', stationCard(station, count));
  }

  function readStoryEditor() {
    const form = $('#story-editor-form');
    const value = name => form.elements.namedItem(name).value.trim();
    const list = name => value(name).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const suspects = list('suspects').map(line => {
      const parts = line.split('|');
      return { name: (parts.shift() || '').trim(), description: parts.join('|').trim() };
    });
    const evidence = list('evidence').map(line => {
      const parts = line.split('|');
      const label = (parts.shift() || '').trim();
      const classification = (parts.join('|') || '').trim().toLowerCase();
      if (classification !== 'real' && classification !== 'red-herring') {
        throw new Error('Evidence rows must end in "| real" or "| red-herring".');
      }
      return { label, isReal: classification === 'real' };
    });
    const stations = [...$('#station-editor').querySelectorAll('.station-editor-block')].map((block, index) => {
      const field = name => block.querySelector('[data-field="' + name + '"]').value.trim();
      return {
        id: block.dataset.stationId || 'station-' + (index + 1),
        room: field('room'),
        activity: field('activity'),
        instructions: field('instructions'),
        unlockCode: field('unlockCode'),
        clue: field('clue'),
        videoId: field('videoId'),
        mapPosition: { x: Number(field('x')), y: Number(field('y')) },
        hints: field('hints').split(/\r?\n/).map(hint => hint.trim()).filter(Boolean)
      };
    });
    return {
      schemaVersion: 1,
      identity: {
        title: value('title'),
        subtitle: value('subtitle'),
        description: value('description'),
        logo: value('logo'),
        mapImage: value('mapImage')
      },
      roles: list('roles'),
      feedbackUrl: value('feedbackUrl'),
      supportEmail: value('supportEmail'),
      briefing: {
        videoId: value('briefingVideo'),
        description: value('briefingDescription'),
        details: value('briefingDetails')
      },
      suspects,
      stations,
      answer: {
        killer: value('killer'),
        evidence,
        motivePrompt: value('motivePrompt')
      },
      debrief: {
        videoId: value('debriefVideo'),
        solution: value('solution'),
        realEvidence: value('realEvidence'),
        redHerrings: value('redHerrings'),
        wrapUp: value('wrapUp')
      }
    };
  }

  function parseStoryEditor() {
    const definition = readStoryEditor();
    $('#story-preview').textContent = [
      definition.identity.title + ' — ' + definition.identity.subtitle,
      definition.identity.description,
      '',
      'BRIEFING',
      definition.briefing.description,
      definition.briefing.details,
      '',
      'SUSPECTS',
      ...definition.suspects.map(suspect => suspect.name + ': ' + suspect.description),
      '',
      'STATIONS',
      ...definition.stations.map((station, index) => (index + 1) + '. ' + station.room + ' — ' +
        station.activity + '\n' + station.instructions + '\nClue: ' + station.clue),
      '',
      'FINAL ANSWER',
      'Correct answer: ' + definition.answer.killer,
      ...definition.answer.evidence.map(item => item.label + ': ' + (item.isReal ? 'real' : 'red herring')),
      '',
      'DEBRIEF',
      definition.debrief.solution
    ].join('\n');
    return definition;
  }

  async function saveStory() {
    $('#story-message').textContent = 'Saving…';
    try {
      const definition = parseStoryEditor();
      const isNew = !currentStoryId;
      const result = await request(isNew ? '/api/owner/stories' : '/api/owner/stories/' + encodeURIComponent(currentStoryId), {
        method: isNew ? 'POST' : 'PUT',
        body: JSON.stringify({ definition })
      });
      if (isNew) currentStoryId = result.story.id;
      $('#story-message').textContent = 'Draft saved. ' + (isNew ? 'You can now publish it from the story list.' : '');
      await loadOwner();
      if (isNew) $('#story-editor-title').textContent = 'Edit ' + definition.identity.title;
    } catch (error) {
      $('#story-message').textContent = error.message;
    }
  }

  async function publishStory(storyId) {
    const story = stories.find(item => item.id === storyId);
    if (!story || !confirm('Publish a new immutable version of "' + story.draft_definition.identity.title + '"?')) return;
    try {
      const result = await request('/api/owner/stories/' + encodeURIComponent(storyId) + '/publish', {
        method: 'POST', body: '{}'
      });
      alert('Published version ' + result.version + '. New sessions will use this version; existing sessions will not change.');
      await loadOwner();
    } catch (error) {
      alert(error.message);
    }
  }

  async function archiveStory(storyId) {
    const story = stories.find(item => item.id === storyId);
    if (!story || !confirm('Archive "' + story.draft_definition.identity.title + '"? This immediately stops existing team and facilitator play. Authorized accounts can still view read-only history.')) return;
    try {
      await request('/api/owner/stories/' + encodeURIComponent(storyId) + '/archive', { method: 'POST', body: '{}' });
      await loadOwner();
    } catch (error) {
      alert(error.message);
    }
  }

  async function createCustomer(event) {
    event.preventDefault();
    $('#invite-result').textContent = '';
    const form = new FormData(event.currentTarget);
    try {
      const result = await request('/api/owner/customers', {
        method: 'POST',
        body: JSON.stringify({
          organizationName: form.get('organizationName'),
          email: form.get('email')
        })
      });
      $('#invite-result').innerHTML = '<div class="success">Account created for <b>' + escapeHtml(result.email) +
        '</b> at ' + escapeHtml(result.organizationName) + '. One-time password: <code>' +
        escapeHtml(result.temporaryPassword) + '</code>. Copy it now; it will not be shown again.</div>';
      event.currentTarget.reset();
      await loadOwner();
    } catch (error) {
      $('#invite-result').innerHTML = '<p class="error">' + escapeHtml(error.message) + '</p>';
    }
  }

  async function createSession(event) {
    event.preventDefault();
    $('#session-created').textContent = 'Creating session…';
    const form = new FormData(event.currentTarget);
    const dateToIso = value => value ? new Date(value).toISOString() : '';
    try {
      const result = await request('/api/owner/sessions', {
        method: 'POST',
        body: JSON.stringify({
          organizationId: form.get('organizationId'),
          facilitatorId: form.get('facilitatorId'),
          storyId: form.get('storyId'),
          companyName: form.get('companyName'),
          accessCode: form.get('accessCode'),
          scheduledStart: dateToIso(form.get('scheduledStart')),
          scheduledEnd: dateToIso(form.get('scheduledEnd'))
        })
      });
      $('#session-created').innerHTML = '<div class="success"><b>Session created.</b><p>Team link: <a href="' +
        escapeHtml(result.joinUrl) + '">' + escapeHtml(result.joinUrl) + '</a></p><p>Session access code: <code>' +
        escapeHtml(result.accessCode) + '</code>. Share the link and code only with the booked group.</p></div>';
      event.currentTarget.reset();
      await loadOwner();
    } catch (error) {
      $('#session-created').innerHTML = '<p class="error">' + escapeHtml(error.message) + '</p>';
    }
  }

  function renderFacilitatorSessions() {
    const selector = $('#session-select');
    selector.innerHTML = '<option value="">Choose a session</option>' + sessions.map(session =>
      '<option value="' + escapeHtml(session.id) + '">' +
      escapeHtml(session.company_name + ' · ' + session.story_slug + ' · ' + session.status) + '</option>').join('');
    const target = new URLSearchParams(location.search).get('session');
    if (target && sessions.some(session => session.id === target)) selector.value = target;
    if (selector.value) selectFacilitatorSession(selector.value);
  }

  async function loadFacilitator() {
    const result = await request('/api/facilitator/sessions');
    sessions = result.sessions;
    renderFacilitatorSessions();
    if (currentUser.role === 'customer') {
      const history = await request('/api/customer/history');
      $('#customer-history').innerHTML = table(
        ['Booking', 'Story version', 'Teams joined', 'Completed', 'Incomplete', 'Session duration'],
        history.history.map(item => '<tr>' + cell(item.company_name) +
          cell(item.story_slug + ' · v' + item.story_version) + cell(item.plays) +
          cell(item.completed) + cell(item.incomplete) +
          cell(item.duration_minutes == null ? '—' : item.duration_minutes + ' minutes') + '</tr>')
      );
    } else {
      $('#customer-history').innerHTML = '<p class="muted">Owner reports are available in the owner portal.</p>';
    }
  }

  async function selectFacilitatorSession(sessionId) {
    selectedSession = sessionId;
    if (eventSource) eventSource.close();
    selectedSnapshot = null;
    $('#facilitator-dashboard').hidden = !sessionId;
    if (!sessionId) return;
    try {
      selectedSnapshot = await request('/api/facilitator/sessions/' + encodeURIComponent(sessionId));
      renderFacilitator();
      eventSource = new EventSource('/api/facilitator/stream/' + encodeURIComponent(sessionId));
      eventSource.onmessage = event => {
        selectedSnapshot = JSON.parse(event.data);
        renderFacilitator();
      };
      eventSource.onerror = () => {
        $('#facilitator-status').textContent = 'Live updates are reconnecting. Refresh if the connection does not recover.';
      };
      $('#facilitator-status').textContent = '';
    } catch (error) {
      $('#facilitator-status').textContent = error.message;
    }
  }

  function renderFacilitator() {
    if (!selectedSnapshot) return;
    const session = selectedSnapshot.session;
    const teams = selectedSnapshot.teams || [];
    const submitted = teams.filter(team => team.submitted_at);
    const online = teams.filter(team => Date.now() - new Date(team.last_seen_at).getTime() < 45000);
    $('#session-summary').innerHTML = '<p><b>' + escapeHtml(session.companyName) + '</b> · ' +
      escapeHtml(session.storySlug) + ' v' + escapeHtml(session.storyVersion) +
      (session.readOnly
        ? ' · <strong>' + (session.storyStatus === 'archived' ? 'Archived story' : 'Ended session') +
          ' — read-only history</strong>'
        : '') + '</p>';
    $('#session-metrics').innerHTML = [
      ['Teams', teams.length], ['Online', online.length], ['Submitted', submitted.length],
      ['Hints opened', teams.reduce((count, team) => count + (team.hints || []).length, 0)]
    ].map(([label, value]) => '<div class="stat">' + escapeHtml(label) + '<strong>' + escapeHtml(value) + '</strong></div>').join('');
    const help = teams.filter(team => team.help_requested_at);
    $('#help-requests').innerHTML = help.map(team => '<div class="warning">Help requested by <b>' +
      escapeHtml(team.name) + '</b> · ' + escapeHtml(dateText(team.help_requested_at)) +
      (session.readOnly ? '' : ' <button class="secondary" data-clear-help="' + escapeHtml(team.id) + '">Dismiss</button>') +
      '</div>').join('');
    $('#facilitator-teams').innerHTML = teams.length ? table(
      ['Team', 'Players and roles', 'Stations', 'Current page', 'Status', 'Hints'],
      teams.map(team => '<tr>' + cell(team.name) +
        '<td>' + (team.members || []).map(member => escapeHtml(member.name + ' · ' + member.role)).join('<br>') + '</td>' +
        cell(team.progress + ' / ' + selectedSnapshot.definition.stations.length) +
        cell(team.submitted_at ? 'Finished' : team.current_page) +
        '<td class="' + (Date.now() - new Date(team.last_seen_at).getTime() < 45000 ? 'online' : 'offline') + '">' +
        (Date.now() - new Date(team.last_seen_at).getTime() < 45000 ? 'Online' : 'Offline') + '</td>' +
        cell((team.hints || []).length) + '</tr>')
    ) : '<p class="muted">Teams appear when they join the session.</p>';
    $('#facilitator-submissions').innerHTML = submitted.length ? submitted.map(team => {
      const evidence = (team.evidence || []).map(item => {
        const key = selectedSnapshot.definition.answer.evidence.find(entry => entry.label === item);
        return '<span class="' + (key?.isReal ? 'online' : 'error') + '">' + escapeHtml(item) + '</span>';
      }).join(', ') || 'None selected';
      return '<article class="result-card"><h3>' + escapeHtml(team.name) + ' · ' +
        escapeHtml(team.score) + '/' + escapeHtml(5 + selectedSnapshot.definition.answer.evidence.length) + '</h3>' +
        '<p>Accused: <b>' + escapeHtml(team.accused) + '</b> · ' +
        (team.correct ? '<span class="online">Correct</span>' : '<span class="error">Incorrect</span>') + '</p>' +
        '<p>Evidence: ' + evidence + '</p><p>Motive and method: ' + escapeHtml(team.motive || '(blank)') + '</p></article>';
    }).join('') : '<p class="muted">No submissions yet.</p>';
    $('#end-session').hidden = session.readOnly || session.status === 'ended';
    if (session.status === 'ended') $('#end-status').textContent = 'This session has ended. Results remain available in history.';
    else if (session.readOnly) $('#end-status').textContent = 'The archived story has stopped play. This session is read-only.';
    else $('#end-status').textContent = '';
  }

  async function endSession() {
    if (!selectedSession || !confirm('End this session and send every connected team to its thank-you screen?')) return;
    $('#end-status').textContent = 'Ending session…';
    try {
      await request('/api/facilitator/sessions/' + encodeURIComponent(selectedSession) + '/end', {
        method: 'POST',
        body: JSON.stringify({ confirm: true })
      });
      $('#end-status').textContent = 'The session ended. Connected teams now see the thank-you screen.';
      const result = await request('/api/facilitator/sessions/' + encodeURIComponent(selectedSession));
      selectedSnapshot = result;
      renderFacilitator();
      await loadFacilitator();
      $('#session-select').value = selectedSession;
    } catch (error) {
      $('#end-status').textContent = error.message;
    }
  }

  async function clearHelp(teamId) {
    try {
      await request('/api/facilitator/sessions/' + encodeURIComponent(selectedSession) + '/clear-help', {
        method: 'POST', body: JSON.stringify({ teamId })
      });
    } catch (error) {
      $('#facilitator-status').textContent = error.message;
    }
  }

  async function initialize() {
    const loginForm = $('#login-form');
    if (loginForm) loginForm.addEventListener('submit', handleLogin);
    const passwordForm = $('#password-form');
    if (passwordForm) passwordForm.addEventListener('submit', changePassword);
    document.querySelectorAll('[data-action="logout"]').forEach(button => button.addEventListener('click', signOut));
    if (location.pathname === '/owner.html') {
      $('#customer-form').addEventListener('submit', createCustomer);
      $('#session-form').addEventListener('change', event => {
        if (event.target.name === 'organizationId') renderFacilitatorOptions();
      });
      $('#new-story').addEventListener('click', () => openStoryEditor(null));
      $('#save-story').addEventListener('click', saveStory);
      $('#preview-story').addEventListener('click', () => {
        try {
          parseStoryEditor();
          $('#story-preview').hidden = false;
          $('#story-message').textContent = 'Preview generated. Full schema validation runs when the draft is saved.';
        } catch (error) {
          $('#story-message').textContent = error.message;
        }
      });
      $('[data-action="close-editor"]').addEventListener('click', () => {
        $('#story-editor').hidden = true;
        currentStoryId = null;
      });
      $('#add-station').addEventListener('click', addStation);
      $('#station-editor').addEventListener('click', event => {
        const block = event.target.closest('.station-editor-block');
        if (!block) return;
        if (event.target.hasAttribute('data-remove-station')) {
          if ($('#station-editor').querySelectorAll('.station-editor-block').length <= 1) {
            $('#story-message').textContent = 'A story must keep at least one station.';
            return;
          }
          block.remove();
          [...$('#station-editor').querySelectorAll('.station-editor-block h3')]
            .forEach((heading, index) => { heading.textContent = 'Station ' + (index + 1); });
        }
        if (event.target.dataset.moveStation) {
          const sibling = event.target.dataset.moveStation === 'up' ? block.previousElementSibling : block.nextElementSibling;
          if (!sibling) return;
          if (event.target.dataset.moveStation === 'up') block.parentElement.insertBefore(block, sibling);
          else block.parentElement.insertBefore(sibling, block);
          [...$('#station-editor').querySelectorAll('.station-editor-block h3')]
            .forEach((heading, index) => { heading.textContent = 'Station ' + (index + 1); });
        }
      });
      $('#stories').addEventListener('click', event => {
        const editId = event.target.dataset.editStory;
        const publishId = event.target.dataset.publishStory;
        const archiveId = event.target.dataset.archiveStory;
        if (editId) openStoryEditor(stories.find(story => story.id === editId));
        if (publishId) publishStory(publishId);
        if (archiveId) archiveStory(archiveId);
      });
      $('#session-form').addEventListener('submit', createSession);
    } else if (location.pathname === '/facilitator.html') {
      $('#session-select').addEventListener('change', event => selectFacilitatorSession(event.target.value));
      $('#end-session').addEventListener('click', endSession);
      $('#help-requests').addEventListener('click', event => {
        if (event.target.dataset.clearHelp) clearHelp(event.target.dataset.clearHelp);
      });
    }
    try {
      const result = await request('/api/auth/me');
      currentUser = result.user;
      csrfToken = result.csrfToken;
      await routeUser();
    } catch (error) {
      showLogin();
      if (error.status !== 401) $('#login-error').textContent = error.message;
    }
  }

  initialize().catch(error => {
    const target = $('#login-error') || $('#facilitator-status');
    if (target) target.textContent = error.message;
  });
})();

'use strict';

(() => {
  const $ = selector => document.querySelector(selector);
  const escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  const joinCode = new URLSearchParams(location.search).get('join') || '';
  let story = null;
  let identity = null;
  let csrfToken = '';
  let team = null;
  let submission = null;
  let eventEnded = false;
  let eventSource = null;
  let timerInterval = null;
  let timerRemaining = 420;

  async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (options.method && options.method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    const response = await fetch(url, { credentials: 'same-origin', ...options, headers });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || 'The request failed.');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function showMessage(message, isError = false) {
    const panel = $('#play-message');
    panel.hidden = !message;
    panel.className = 'panel ' + (isError ? 'error' : 'notice');
    panel.textContent = message || '';
  }

  function video(videoId) {
    if (!videoId) return '';
    return '<div class="youtube"><iframe src="https://www.youtube-nocookie.com/embed/' +
      encodeURIComponent(videoId) + '" title="Activity video" allowfullscreen loading="lazy"></iframe></div>';
  }

  function orderedPages() {
    return ['home', 'case', 'suspects', 'map', 'hints', ...story.stations.map((station, index) => 's' + (index + 1)), 'solve', 'debrief'];
  }

  function pageTitle(page) {
    if (/^s\d+$/.test(page)) {
      const station = story.stations[Number(page.slice(1)) - 1];
      return station ? station.room : 'Station';
    }
    return ({
      home: 'Home', case: 'The Case', suspects: 'Suspects', map: 'Floor Plan',
      hints: 'Hints', solve: 'Solve It', debrief: 'Debrief'
    })[page] || page;
  }

  function isPageAvailable(page) {
    if (page === 'solve') return team.progress >= story.stations.length;
    if (page === 'debrief') return !!submission || eventEnded;
    const station = /^s(\d+)$/.exec(page);
    if (station) return Number(station[1]) <= team.progress + 1;
    return true;
  }

  function renderNavigation(currentPage) {
    const nav = $('#play-nav');
    nav.hidden = eventEnded || !!submission;
    nav.innerHTML = orderedPages().filter(page => page !== 'debrief' || isPageAvailable(page))
      .map(page => isPageAvailable(page)
        ? '<a href="#' + escapeHtml(page) + '" class="' + (page === currentPage ? 'active' : '') + '">' +
          escapeHtml(pageTitle(page)) + '</a>'
        : '').join('');
  }

  function renderHome() {
    return '<h1>' + escapeHtml(identity.title) + '</h1><p><i>' + escapeHtml(identity.subtitle) + '</i></p>' +
      '<section class="card"><p>' + escapeHtml(identity.description) + '</p>' +
      '<p><b>Team:</b> ' + escapeHtml(team.name) + ' · <b>Player:</b> ' + escapeHtml(team.playerName) +
      ' · <b>Role:</b> ' + escapeHtml(team.role) + '</p><p>Use your own device to record the clues and work through the stations together.</p></section>';
  }

  function renderCase() {
    return '<h1>The Case</h1>' + video(story.briefing.videoId) +
      '<section class="card"><h2>Briefing</h2><p>' + escapeHtml(story.briefing.description) +
      '</p><pre>' + escapeHtml(story.briefing.details) + '</pre></section>';
  }

  function renderSuspects() {
    return '<h1>Suspects</h1>' + story.suspects.map(suspect =>
      '<section class="card"><h2>' + escapeHtml(suspect.name) + '</h2><p>' +
      escapeHtml(suspect.description) + '</p></section>').join('');
  }

  function renderMap() {
    const image = identity.mapImage;
    if (!image) {
      return '<h1>Station Map</h1><p>Complete each station in order. Select the next available station below.</p>' +
        '<ol>' + story.stations.map((station, index) =>
          '<li>' + (index < team.progress ? '&#10003; ' : '') +
          (index <= team.progress ? '<a href="#s' + (index + 1) + '">' : '') +
          escapeHtml(station.room) + (index <= team.progress ? '</a>' : ' (locked)') + '</li>').join('') + '</ol>';
    }
    return '<h1>Floor Plan</h1><div class="floor-plan"><img src="' + escapeHtml(image) +
      '" alt="Office floor plan">' + story.stations.map((station, index) => {
        const point = station.mapPosition || { x: 50, y: 50 };
        const enabled = index <= team.progress;
        return '<a class="map-marker ' + (enabled ? '' : 'locked') + '" href="' +
          (enabled ? '#s' + (index + 1) : '#map') + '" style="left:' + Number(point.x) +
          '%;top:' + Number(point.y) + '%" aria-disabled="' + !enabled + '">' +
          (index + 1) + '. ' + escapeHtml(station.room) + '</a>';
      }).join('') + '</div>';
  }

  function renderStationsList() {
    return '<h1>Hints</h1><p>Open hints in order if your team needs support.</p>' +
      story.stations.map((station, stationIndex) => '<section class="card"><h2>' +
        escapeHtml(station.room) + '</h2>' + (station.hints || []).map((hint, hintIndex) =>
          '<details data-station="' + (stationIndex + 1) + '" data-hint="' + hintIndex +
          '"><summary>Hint ' + (hintIndex + 1) + '</summary><p>' +
          escapeHtml(hint) + '</p></details>').join('') + '</section>').join('');
  }

  function renderStation(index) {
    const station = story.stations[index];
    if (!station) return renderMap();
    const unlocked = team.progress >= index + 1;
    return '<h1>Station ' + (index + 1) + ': ' + escapeHtml(station.room) + '</h1>' +
      '<h2>' + escapeHtml(station.activity) + '</h2>' +
      '<button class="secondary" id="start-timer">Start 7:00 timer</button><span id="timer-display" class="marker"></span>' +
      video(station.videoId) + '<section class="card"><pre>' + escapeHtml(station.instructions) + '</pre></section>' +
      (unlocked
        ? '<section class="card"><h2>Unlocked clue</h2><pre>' + escapeHtml(station.clue) + '</pre></section>' +
          '<p><a class="button" href="#map">Back to floor plan</a></p>'
        : '<form id="unlock-form" class="card"><label>Station code<input name="code" autocomplete="off" required></label>' +
          '<button>Unlock clue</button><p class="error" id="unlock-error" role="alert"></p></form>');
  }

  function renderSolve() {
    return '<h1>Solve It</h1><section class="card"><p>' +
      escapeHtml(story.answer.motivePrompt) + '</p><form id="answer-form">' +
      '<label>Who is responsible?<select name="accused" required>' +
      story.suspects.map(suspect => '<option value="' + escapeHtml(suspect.name) + '">' +
        escapeHtml(suspect.name) + '</option>').join('') + '</select></label>' +
      '<label>Reasoning<textarea name="motive" rows="5"></textarea></label>' +
      '<p><b>Select evidence supporting your answer:</b></p>' +
      story.answer.evidence.map(item => '<label><input type="checkbox" name="evidence" value="' +
        escapeHtml(item.label) + '" style="width:auto">' + escapeHtml(item.label) + '</label>').join('') +
      '<button>Submit your team answer</button><p class="error" id="answer-error" role="alert"></p></form></section>';
  }

  function renderThankYou() {
    const score = submission
      ? '<p>Your score: <b>' + escapeHtml(submission.score) + '/' +
        escapeHtml(5 + story.answer.evidence.length) + '</b> · ' +
        (submission.correct ? 'Correct!' : 'Not quite.') + '</p>'
      : '';
    return '<section class="card" style="text-align:center;padding:2rem"><h1>Thank you, ' +
      escapeHtml(team.name) + '!</h1><p>Your team has finished this mystery. We hope you enjoyed playing together.</p>' +
      score + (story.feedbackUrl ? '<a class="feedback-button" href="' + escapeHtml(story.feedbackUrl) +
        '" target="_blank" rel="noopener noreferrer">Share your feedback</a>' : '') +
      (isPageAvailable('debrief') ? '<p><a href="#debrief">Review the solution and debrief</a></p>' : '') +
      '</section>';
  }

  function renderDebrief() {
    if (!isPageAvailable('debrief')) return renderThankYou();
    return '<h1>Debrief</h1>' + (submission
      ? '<section class="card"><p>Your answer: <b>' + escapeHtml(submission.accused) +
        '</b> · ' + (submission.correct ? 'Correct' : 'Not quite') + ' · Score ' +
        escapeHtml(submission.score) + '/' + escapeHtml(5 + story.answer.evidence.length) + '</p></section>'
      : '<section class="card"><p>The facilitator ended this session. Here is the solution.</p></section>') +
      video(story.debrief?.videoId) + '<section class="card"><h2>Solution</h2><pre>' +
      escapeHtml(story.debrief?.solution || '') + '</pre><p><b>Real evidence:</b> ' +
      escapeHtml(story.debrief?.realEvidence || '') + '</p><p><b>Red herrings:</b> ' +
      escapeHtml(story.debrief?.redHerrings || '') + '</p></section><section class="card"><h2>Wrap-up</h2><pre>' +
      escapeHtml(story.debrief?.wrapUp || '') + '</pre></section>';
  }

  function render() {
    if (!story || !team) return;
    let page = location.hash.slice(1) || 'home';
    if ((eventEnded || submission) && page !== 'debrief') page = 'thankyou';
    if (!isPageAvailable(page)) {
      page = 'home';
      location.hash = '#home';
    }
    renderNavigation(page);
    const app = $('#play-app');
    app.className = 'play-content';
    if (page === 'home') app.innerHTML = renderHome();
    else if (page === 'case') app.innerHTML = renderCase();
    else if (page === 'suspects') app.innerHTML = renderSuspects();
    else if (page === 'map') app.innerHTML = renderMap();
    else if (page === 'hints') app.innerHTML = renderStationsList();
    else if (page === 'solve') app.innerHTML = renderSolve();
    else if (page === 'debrief') app.innerHTML = renderDebrief();
    else if (/^s\d+$/.test(page)) app.innerHTML = renderStation(Number(page.slice(1)) - 1);
    else app.innerHTML = renderHome();
    app.hidden = false;
    $('#play-footer').hidden = eventEnded || !!submission;
    if (!eventEnded && !submission) reportPage(page);
    bindPageActions();
  }

  function bindPageActions() {
    const unlockForm = $('#unlock-form');
    if (unlockForm) unlockForm.addEventListener('submit', unlockStation);
    const answerForm = $('#answer-form');
    if (answerForm) answerForm.addEventListener('submit', submitAnswer);
    const timerButton = $('#start-timer');
    if (timerButton) timerButton.addEventListener('click', startTimer);
    document.querySelectorAll('details[data-hint]').forEach(details => details.addEventListener('toggle', () => {
      if (details.open) sendEvent('hint', {
        station: Number(details.dataset.station),
        hintIndex: Number(details.dataset.hint)
      }).catch(showError);
    }));
  }

  function applyState(result) {
    csrfToken = result.csrfToken;
    team = result.team;
    submission = result.submission;
    eventEnded = result.eventEnded;
    story = result.story;
    identity = story.identity;
    if (result.killer) story.answer.killer = result.killer;
    $('#story-title').textContent = identity.title;
    $('#story-subtitle').textContent = identity.subtitle;
    $('#story-logo').src = identity.logo || '/assets/Nerdy%20Nutrition%20Logo.jpg';
    render();
  }

  async function refreshState() {
    applyState(await api('/api/play/state?join=' + encodeURIComponent(joinCode)));
  }

  async function submitAnswer(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = {
      accused: form.get('accused'),
      motive: form.get('motive'),
      evidence: form.getAll('evidence')
    };
    $('#answer-error').textContent = '';
    try {
      await sendEvent('submit', payload);
      await refreshState();
    } catch (error) {
      $('#answer-error').textContent = error.message;
    }
  }

  async function callFacilitator() {
    $('#help-status').textContent = 'Notifying your facilitator…';
    try {
      await sendEvent('help');
      $('#help-status').textContent = 'Your facilitator has been notified.';
    } catch (error) {
      $('#help-status').textContent = error.message;
    }
  }

  async function unlockStation(event) {
    event.preventDefault();
    const number = Number(location.hash.slice(2));
    const code = new FormData(event.currentTarget).get('code');
    $('#unlock-error').textContent = '';
    try {
      await sendEvent('unlock', { station: number, code });
      await refreshState();
    } catch (error) {
      $('#unlock-error').textContent = error.message;
    }
  }

  async function sendEvent(type, data = {}) {
    return api('/api/play/event?join=' + encodeURIComponent(joinCode), {
      method: 'POST',
      body: JSON.stringify({ type, ...data })
    });
  }

  function reportPage(page) {
    if (!team) return;
    sendEvent('page', { page }).catch(showError);
  }

  function showError(error) {
    showMessage(error.message || 'An unexpected error occurred.', true);
  }

  function startTimer() {
    clearInterval(timerInterval);
    timerRemaining = 420;
    const output = $('#timer-display');
    const update = () => {
      output.textContent = Math.floor(timerRemaining / 60) + ':' +
        String(timerRemaining % 60).padStart(2, '0');
      if (timerRemaining <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;
        output.textContent = 'Time!';
      } else {
        timerRemaining -= 1;
      }
    };
    update();
    timerInterval = setInterval(update, 1000);
  }

  function connectStream() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource('/api/play/stream?join=' + encodeURIComponent(joinCode));
    eventSource.onmessage = async event => {
      const data = JSON.parse(event.data);
      if (data.storyArchived) {
        eventSource.close();
        showMessage('This story has been archived. Contact your facilitator for assistance.', true);
        $('#play-app').hidden = true;
        return;
      }
      if (data.eventEnded) {
        eventEnded = true;
        try {
          await refreshState();
        } catch (error) {
          showError(error);
        }
      } else if (data.team?.submitted_at && !submission) {
        await refreshState().catch(showError);
      }
    };
    eventSource.onerror = () => {
      if (eventSource && !eventEnded) showMessage('Reconnecting to the live session…');
    };
  }

  async function joinTeam(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    $('#join-error').textContent = '';
    try {
      const result = await api('/api/play/join', {
        method: 'POST',
        body: JSON.stringify({
          joinCode,
          accessCode: form.get('accessCode'),
          teamName: form.get('teamName'),
          playerName: form.get('playerName'),
          role: form.get('role')
        })
      });
      csrfToken = result.csrfToken;
      team = {
        id: result.teamId,
        name: result.teamName,
        playerName: result.playerName,
        role: result.role,
        progress: 0
      };
      await refreshState();
      $('#join-panel').hidden = true;
      connectStream();
    } catch (error) {
      $('#join-error').textContent = error.message;
    }
  }

  function showJoin() {
    $('#join-panel').hidden = false;
    $('#play-app').hidden = true;
  }

  async function initialize() {
    if (!joinCode) throw new Error('Open the team link supplied by your facilitator to join a session.');
    $('#join-form').addEventListener('submit', joinTeam);
    $('#call-facilitator').addEventListener('click', callFacilitator);
    addEventListener('hashchange', render);
    try {
      const state = await api('/api/play/state?join=' + encodeURIComponent(joinCode));
      applyState(state);
      $('#join-panel').hidden = true;
      render();
      connectStream();
    } catch (error) {
      if (error.status !== 401) throw error;
      const bootstrap = await api('/api/play/bootstrap?join=' + encodeURIComponent(joinCode));
      story = bootstrap.story;
      identity = bootstrap.identity;
      document.title = identity.title + ' · Team Play';
      $('#story-title').textContent = identity.title;
      $('#story-subtitle').textContent = identity.subtitle;
      $('#story-logo').src = identity.logo || '/assets/Nerdy%20Nutrition%20Logo.jpg';
      $('#join-form [name="role"]').innerHTML = '<option value="">Choose your role</option>' +
        bootstrap.roles.map(role => '<option value="' + escapeHtml(role) + '">' +
          escapeHtml(role) + '</option>').join('');
      showJoin();
    }
  }

  initialize().catch(error => showMessage(error.message, true));

  setInterval(() => {
    if (team && csrfToken && !eventEnded && !submission) {
      sendEvent('ping', { page: location.hash.slice(1) || 'home' }).catch(showError);
    }
  }, 20000);
})();

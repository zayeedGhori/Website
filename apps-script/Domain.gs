'use strict';

function normalizeText_(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function plainText_(value, label, maxLength) {
  var text = String(value || '').trim();
  if (!text || text.length > maxLength || /[<>]/.test(text)) {
    throw new Error(label + ' is required and must be plain text.');
  }
  return text;
}

function validateStory_(story) {
  if (!story || story.schemaVersion !== 1) throw new Error('Story must use schemaVersion 1.');
  var identity = story.identity || {};
  plainText_(identity.title, 'Story title', 100);
  plainText_(identity.subtitle, 'Story subtitle', 180);
  plainText_(identity.description, 'Story description', 1000);
  [identity.logo, identity.mapImage].filter(Boolean).forEach(function(url) {
    if (!/^https:\/\//i.test(String(url)) && !/^\/assets\/[A-Za-z0-9._%\-]+$/.test(String(url))) {
      throw new Error('Story images must use HTTPS URLs or local /assets/ paths.');
    }
  });
  if (!Array.isArray(story.roles) || story.roles.length < 1 || story.roles.length > 12) {
    throw new Error('Define between 1 and 12 team roles.');
  }
  story.roles.forEach(function(role) { plainText_(role, 'Role', 60); });
  plainText_(story.briefing && story.briefing.description, 'Briefing introduction', 5000);
  plainText_(story.briefing && story.briefing.details, 'Briefing details', 10000);
  if (!Array.isArray(story.suspects) || story.suspects.length < 2 || story.suspects.length > 30) {
    throw new Error('Define 2 to 30 suspects.');
  }
  story.suspects.forEach(function(suspect) {
    plainText_(suspect.name, 'Suspect name', 100);
    plainText_(suspect.description, 'Suspect description', 1000);
  });
  if (!Array.isArray(story.stations) || story.stations.length < 1 || story.stations.length > 12) {
    throw new Error('A story must contain between 1 and 12 stations.');
  }
  story.stations.forEach(function(station, index) {
    var prefix = 'Station ' + (index + 1) + ' ';
    plainText_(station.room, prefix + 'room', 100);
    plainText_(station.activity, prefix + 'activity', 120);
    plainText_(station.instructions, prefix + 'instructions', 5000);
    plainText_(station.unlockCode, prefix + 'code', 32);
    plainText_(station.clue, prefix + 'clue', 10000);
    if (!Array.isArray(station.hints) || station.hints.length > 12) {
      throw new Error(prefix + 'must have a valid hint list.');
    }
    station.hints.forEach(function(hint) { plainText_(hint, prefix + 'hint', 1000); });
    if (station.mapPosition) {
      ['x', 'y'].forEach(function(axis) {
        var coordinate = Number(station.mapPosition[axis]);
        if (!isFinite(coordinate) || coordinate < 0 || coordinate > 100) {
          throw new Error(prefix + 'map coordinates must be between 0 and 100.');
        }
      });
    }
    validateVideoId_(station.videoId);
  });
  if (!story.suspects.some(function(suspect) { return suspect.name === story.answer.killer; })) {
    throw new Error('The answer key must name one of the listed suspects.');
  }
  if (!Array.isArray(story.answer.evidence) || story.answer.evidence.length < 1 ||
      story.answer.evidence.length > 30) throw new Error('Define real evidence and red herrings.');
  var evidenceNames = {};
  story.answer.evidence.forEach(function(item) {
    plainText_(item.label, 'Evidence label', 150);
    if (typeof item.isReal !== 'boolean') throw new Error('Mark each evidence item as real or a red herring.');
    var key = normalizeText_(item.label);
    if (evidenceNames[key]) throw new Error('Evidence labels must be unique.');
    evidenceNames[key] = true;
  });
  plainText_(story.answer.motivePrompt, 'Final answer prompt', 500);
  plainText_(story.debrief && story.debrief.solution, 'Solution', 10000);
  plainText_(story.debrief && story.debrief.realEvidence, 'Real evidence summary', 2000);
  plainText_(story.debrief && story.debrief.redHerrings, 'Red herrings summary', 2000);
  plainText_(story.debrief && story.debrief.wrapUp, 'Debrief wrap-up', 5000);
  validateVideoId_(story.briefing.videoId);
  validateVideoId_(story.debrief.videoId);
  if (story.feedbackUrl && !/^https:\/\/[^\s]+$/i.test(story.feedbackUrl)) {
    throw new Error('Feedback URL must use HTTPS.');
  }
  return story;
}

function validateVideoId_(value) {
  if (value && !/^[\w-]{6,20}$/.test(String(value))) {
    throw new Error('YouTube IDs must contain 6-20 letters, numbers, underscores, or hyphens.');
  }
}

function publicStory_(source, options) {
  var story = JSON.parse(JSON.stringify(source));
  options = options || {};
  story.stations.forEach(function(station, index) {
    delete station.unlockCode;
    if (!options.revealAll && index >= options.progress) delete station.clue;
  });
  if (!options.solution) {
    delete story.answer.killer;
    story.answer.evidence = story.answer.evidence.map(function(item) { return { label: item.label }; });
    delete story.debrief;
  }
  return story;
}

function scoreSubmission_(story, payload) {
  var accused = String(payload.accused || '').trim();
  if (!story.suspects.some(function(suspect) { return suspect.name === accused; })) {
    throw new Error('Choose a suspect from the list.');
  }
  var validEvidence = {};
  story.answer.evidence.forEach(function(item) { validEvidence[item.label] = item.isReal; });
  var selected = Array.isArray(payload.evidence) ? payload.evidence : [];
  var evidence = [];
  selected.forEach(function(label) {
    if (Object.prototype.hasOwnProperty.call(validEvidence, label) && evidence.indexOf(label) < 0) evidence.push(label);
  });
  var score = accused === story.answer.killer ? 5 : 0;
  story.answer.evidence.forEach(function(item) {
    if (evidence.indexOf(item.label) >= 0 === item.isReal) score++;
  });
  return {
    accused: accused,
    motive: String(payload.motive || '').trim().slice(0, 5000),
    evidence: evidence,
    score: score,
    correct: accused === story.answer.killer
  };
}

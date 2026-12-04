'use strict';

class DomainError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const normalize = value => String(value || '')
  .normalize('NFKC')
  .trim()
  .replace(/\s+/g, ' ')
  .toLocaleLowerCase('en');

const cleanText = (value, limit = 500) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, limit);
};

function validateStory(input) {
  if (!input || input.schemaVersion !== 1 || typeof input !== 'object') {
    throw new DomainError('Story must use schemaVersion 1.');
  }
  const { identity, roles, briefing, suspects, stations, answer, debrief } = input;
  const requiredText = (value, label, max = 5000) => {
    const text = cleanText(value, max);
    if (!text || /[<>]/.test(text)) {
      throw new DomainError(label + ' is required and must be plain text (HTML is not allowed).');
    }
    return text;
  };
  requiredText(identity?.title, 'Story title', 100);
  requiredText(identity?.subtitle, 'Story subtitle', 180);
  requiredText(identity?.description, 'Story description', 1000);
  for (const assetPath of [identity.logo, identity.mapImage].filter(Boolean)) {
    if (typeof assetPath !== 'string' || !/^\/assets\/[A-Za-z0-9._%\-]+$/.test(assetPath)) {
      throw new DomainError('Story logos and maps must point to a local /assets/ file.');
    }
  }
  requiredText(briefing?.description, 'Briefing description', 5000);
  requiredText(briefing?.details, 'Briefing details', 10000);
  if (!Array.isArray(roles) || roles.length < 1 || roles.length > 12 ||
      roles.some(role => !cleanText(role, 60) || /[<>]/.test(role))) {
    throw new DomainError('Define between 1 and 12 plain-text team roles.');
  }
  if (!Array.isArray(suspects) || suspects.length < 2 || suspects.length > 30 ||
      suspects.some(suspect => !cleanText(suspect?.name, 100) || !cleanText(suspect?.description, 1000) ||
        /[<>]/.test(suspect.name + suspect.description))) {
    throw new DomainError('Define 2 to 30 suspects with plain-text names and descriptions.');
  }
  if (!Array.isArray(stations) || stations.length < 1 || stations.length > 12) {
    throw new DomainError('A story must contain between 1 and 12 stations.');
  }
  stations.forEach((station, index) => {
    for (const [field, label, max] of [
      ['room', 'room name', 100],
      ['activity', 'activity name', 120],
      ['instructions', 'instructions', 5000],
      ['unlockCode', 'unlock code', 32],
      ['clue', 'clue', 10000]
    ]) requiredText(station?.[field], 'Station ' + (index + 1) + ' ' + label, max);
    if (!Array.isArray(station.hints) || station.hints.length > 12 ||
        station.hints.some(hint => !cleanText(hint, 1000) || /[<>]/.test(hint))) {
      throw new DomainError('Station ' + (index + 1) + ' must have plain-text hints.');
    }
    if (station.mapPosition &&
        (!Number.isFinite(Number(station.mapPosition.x)) || !Number.isFinite(Number(station.mapPosition.y)) ||
         Number(station.mapPosition.x) < 0 || Number(station.mapPosition.x) > 100 ||
         Number(station.mapPosition.y) < 0 || Number(station.mapPosition.y) > 100)) {
      throw new DomainError('Station ' + (index + 1) + ' map coordinates must be between 0 and 100.');
    }
  });
  if (!suspects.some(suspect => suspect.name === answer?.killer)) {
    throw new DomainError('The answer key must name one of the listed suspects.');
  }
  if (!Array.isArray(answer?.evidence) || answer.evidence.length < 1 || answer.evidence.length > 30 ||
      answer.evidence.some(item => !cleanText(item?.label, 150) || typeof item.isReal !== 'boolean')) {
    throw new DomainError('Define evidence labels and mark each as real evidence or a red herring.');
  }
  if (new Set(answer.evidence.map(item => normalize(item.label))).size !== answer.evidence.length) {
    throw new DomainError('Evidence labels must be unique.');
  }
  requiredText(answer.motivePrompt, 'Final answer prompt', 500);
  requiredText(debrief?.solution, 'Debrief solution', 10000);
  requiredText(debrief?.realEvidence, 'Real evidence summary', 2000);
  requiredText(debrief?.redHerrings, 'Red herrings summary', 2000);
  requiredText(debrief?.wrapUp, 'Debrief wrap-up', 5000);
  for (const videoId of [briefing.videoId, debrief.videoId, ...stations.map(station => station.videoId)]) {
    if (videoId && !/^[\w-]{6,20}$/.test(videoId)) {
      throw new DomainError('YouTube video IDs must be 6-20 letters, numbers, underscores, or hyphens.');
    }
  }
  if (input.feedbackUrl && !/^https:\/\/[^\s]+$/i.test(input.feedbackUrl)) {
    throw new DomainError('Feedback URL must use HTTPS.');
  }
  return input;
}

function publicStory(definition, showSolution = false, progress = 0) {
  const result = JSON.parse(JSON.stringify(definition));
  result.stations.forEach((station, index) => {
    delete station.unlockCode;
    if (!showSolution && index >= progress) delete station.clue;
  });
  if (!showSolution) {
    delete result.answer.killer;
    result.answer.evidence = result.answer.evidence.map(({ label }) => ({ label }));
    delete result.debrief;
  }
  return result;
}

function storyStats(definition, teamInput) {
  const accused = cleanText(teamInput.accused, 100);
  if (!definition.suspects.some(suspect => suspect.name === accused)) {
    throw new DomainError('Choose one of the listed suspects.');
  }
  const evidenceLabels = new Set(definition.answer.evidence.map(item => item.label));
  const evidence = [...new Set((Array.isArray(teamInput.evidence) ? teamInput.evidence : [])
    .filter(value => typeof value === 'string' && evidenceLabels.has(value)))];
  const score = (accused === definition.answer.killer ? 5 : 0) +
    definition.answer.evidence.reduce((total, item) => total + (evidence.includes(item.label) === item.isReal ? 1 : 0), 0);
  return {
    accused,
    motive: cleanText(teamInput.motive, 5000),
    evidence,
    score,
    correct: accused === definition.answer.killer
  };
}

module.exports = { DomainError, normalize, validateStory, publicStory, storyStats };

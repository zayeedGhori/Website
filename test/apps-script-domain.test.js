'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const definition = require('../stories/dead-weight.json');
const domain = vm.createContext({});
for (const file of ['Domain.gs', 'Code.gs']) {
  const source = fs.readFileSync(path.join(__dirname, '../apps-script', file), 'utf8');
  new vm.Script(source, { filename: file }).runInContext(domain);
}

test('Apps Script domain validates the Dead Weight story', () => {
  assert.equal(domain.validateStory_(definition), definition);
});

test('Apps Script public story redacts answers and server scoring stays authoritative', () => {
  const active = domain.publicStory_(definition, { progress: 1 });
  assert.equal(active.stations[0].clue, definition.stations[0].clue);
  assert.equal('clue' in active.stations[1], false);
  assert.equal('unlockCode' in active.stations[0], false);
  assert.equal('killer' in active.answer, false);
  assert.equal('debrief' in active, false);

  const result = JSON.parse(JSON.stringify(domain.scoreSubmission_(definition, {
    accused: 'Morgan Lee',
    evidence: ['Termination letter', 'Fingerprint on the receipt', "Morgan's badge swipe"],
    motive: 'The correct team explanation.'
  })));
  assert.equal(result.correct, true);
  assert.equal(result.score, 11);
});

test('Apps Script story validation rejects unsafe markup and invalid feedback URLs', () => {
  const markup = structuredClone(definition);
  markup.stations[0].clue = '<script>alert(1)</script>';
  assert.throws(() => domain.validateStory_(markup), /plain text/);

  const insecureFeedback = structuredClone(definition);
  insecureFeedback.feedbackUrl = 'http://example.test/form';
  assert.throws(() => domain.validateStory_(insecureFeedback), /HTTPS/);
});

test('Apps Script sheet writes protect user-entered strings from formula execution', () => {
  assert.equal(domain.safeSheetValue_('=IMPORTXML("https://example.test", "//a")'),
    '\'=IMPORTXML("https://example.test", "//a")');
  assert.equal(domain.safeSheetValue_('ordinary text'), 'ordinary text');
});

test('archived stories do not disclose the answer through team state', () => {
  domain.requireTeam_ = () => ({ sessionId: 'session', teamId: 'team' });
  domain.findById_ = (sheet, id) => {
    if (sheet === 'Sessions') return { id: 'session', storyId: 'story', storyVersion: 1, status: 'ended' };
    if (sheet === 'Stories') return { id: 'story', status: 'archived' };
    return null;
  };
  domain.expireSessionIfNeeded_ = () => {};

  assert.throws(() => domain.teamState('team-token', 'join-token'), /archived/);
});

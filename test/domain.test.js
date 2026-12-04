'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const definition = require('../stories/dead-weight.json');
const { validateStory, publicStory, storyStats, normalize } = require('../domain');

test('the migrated Dead Weight story matches the typed story contract', () => {
  assert.equal(validateStory(definition), definition);
  assert.equal(definition.stations.length, 4);
});

test('team-facing story hides answers and unlock codes until the solution is available', () => {
  const active = publicStory(definition);
  assert.equal('killer' in active.answer, false);
  assert.equal('isReal' in active.answer.evidence[0], false);
  assert.equal('unlockCode' in active.stations[0], false);
  assert.equal('clue' in active.stations[0], false);
  assert.equal('debrief' in active, false);

  const activeAfterFirstStation = publicStory(definition, false, 1);
  assert.ok(activeAfterFirstStation.stations[0].clue);
  assert.equal('clue' in activeAfterFirstStation.stations[1], false);

  const finished = publicStory(definition, true, 4);
  assert.equal(finished.answer.killer, definition.answer.killer);
  assert.equal(finished.answer.evidence[0].isReal, true);
  assert.equal('unlockCode' in finished.stations[0], false);
  assert.ok(finished.debrief);
});

test('server-side scoring awards the correct answer and validates real evidence', () => {
  const answer = storyStats(definition, {
    accused: 'Morgan Lee',
    evidence: ['Termination letter', 'Fingerprint on the receipt', "Morgan's badge swipe"],
    motive: 'A valid team explanation.'
  });
  assert.equal(answer.score, 11);
  assert.equal(answer.correct, true);

  const wrongAnswer = storyStats(definition, {
    accused: 'Riley Marks',
    evidence: ['Termination letter', 'Fingerprint on the receipt', "Morgan's badge swipe", 'Not evidence']
  });
  assert.equal(wrongAnswer.score, 6);
  assert.equal(wrongAnswer.correct, false);
  assert.deepEqual(wrongAnswer.evidence, [
    'Termination letter',
    'Fingerprint on the receipt',
    "Morgan's badge swipe"
  ]);
});

test('story validation rejects markup, insecure feedback links, and malformed station positions', () => {
  const markup = structuredClone(definition);
  markup.stations[0].clue = '<script>alert(1)</script>';
  assert.throws(() => validateStory(markup), /plain text/);

  const insecureFeedback = structuredClone(definition);
  insecureFeedback.feedbackUrl = 'http://example.test/form';
  assert.throws(() => validateStory(insecureFeedback), /HTTPS/);

  const badPosition = structuredClone(definition);
  badPosition.stations[0].mapPosition.x = 150;
  assert.throws(() => validateStory(badPosition), /coordinates/);
});

test('team names normalize whitespace and Unicode consistently', () => {
  assert.equal(normalize('  Blue  Team  '), normalize('Blue Team'));
  assert.equal(normalize('Ｓｃｏｕｔｓ'), normalize('Scouts'));
});

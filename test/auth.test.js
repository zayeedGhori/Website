'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { hashPassword, verifyPassword, randomToken, hashToken } = require('../auth');

test('password verification accepts only the matching password', () => {
  const stored = hashPassword('a sufficiently long test password');
  assert.equal(verifyPassword('a sufficiently long test password', stored), true);
  assert.equal(verifyPassword('different password', stored), false);
  assert.equal(verifyPassword('anything', 'invalid'), false);
});

test('session tokens are random and stored as one-way hashes', () => {
  const first = randomToken();
  const second = randomToken();
  assert.notEqual(first, second);
  assert.notEqual(hashToken(first), first);
  assert.equal(hashToken(first), hashToken(first));
});

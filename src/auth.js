'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');

function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const actualHash = createHash('sha256').update(actual).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash) && actual.length > 0 && expected.length > 0;
}

function isAuthorized(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return equalSecret(header.slice(7), token);
}

module.exports = { equalSecret, isAuthorized };

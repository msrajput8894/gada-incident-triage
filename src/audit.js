'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function hash(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

function recordAudit(event, fields = {}) {
  const record = {
    time: new Date().toISOString(),
    service: 'gada-incident-triage',
    event,
    ...fields,
  };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function createAudit(filePath, writeOutput = (line) => process.stdout.write(line)) {
  return (event, fields = {}) => {
    const record = {
      time: new Date().toISOString(),
      service: 'gada-incident-triage',
      event,
      ...fields,
    };
    const line = `${JSON.stringify(record)}\n`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const descriptor = fs.openSync(filePath, 'a', 0o600);
    try {
      fs.fchmodSync(descriptor, 0o600);
      fs.writeSync(descriptor, line);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    writeOutput(line);
  };
}

module.exports = { createAudit, hash, recordAudit };

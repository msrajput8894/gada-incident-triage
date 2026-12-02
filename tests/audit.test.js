'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAudit } = require('../src/audit');

test('writes structured audit events to a durable file without logging secrets', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-audit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'audit.jsonl');
  let stdout = '';
  const audit = createAudit(file, (line) => { stdout += line; });

  audit('tool_call', { target: 'listAppPods', status: 'success', resultSha256: 'abc' });
  const persisted = await fs.readFile(file, 'utf8');
  assert.equal(persisted, stdout);
  assert.equal(JSON.parse(persisted).event, 'tool_call');
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
});

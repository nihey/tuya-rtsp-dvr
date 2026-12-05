import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// index.js calls main() on import (starts recording), so smoke tests verify
// the entry point and project manifest without importing it.

test('package.json declares an ESM entry point with a start script', () => {
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.main, 'index.js');
  assert.equal(pkg.scripts.start, 'node index.js');
});

test('package.json declares the runtime dependencies index.js imports', () => {
  const source = readFileSync(join(root, 'index.js'), 'utf8');
  assert.ok(source.includes("from '@aws-sdk/client-s3'"));
  assert.ok(source.includes("import 'dotenv/config'"));
  assert.ok(pkg.dependencies['@aws-sdk/client-s3']);
  assert.ok(pkg.dependencies['dotenv']);
});

test('index.js parses as valid ESM (node --check)', () => {
  const result = spawnSync(process.execPath, ['--check', 'index.js'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});

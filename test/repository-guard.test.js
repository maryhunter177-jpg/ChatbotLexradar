import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const source = path.resolve('src');
const repositories = path.join(source, 'repositories');
const guarded = ['audit', 'webhookEvents'];

function files(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return full === repositories ? [] : files(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('as listas com repositório só são alteradas pelo repositório', () => {
  const pattern = new RegExp(`\\bstate\\.(${guarded.join('|')})\\s*(\\.\\s*(unshift|push|splice|reverse)\\s*\\(|=(?!=))`);
  const violations = [];
  for (const file of files(source)) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (pattern.test(line)) violations.push(`${path.relative(source, file)}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(violations, [], `Use o repositório em src/repositories em vez de alterar a lista diretamente:\n${violations.join('\n')}`);
});

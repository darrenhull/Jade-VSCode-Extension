'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), { EventEmitter } = require('node:events');
const { CliWorkingSession } = require('../../extension/src/cli-client');

test('typed test outcomes reach only their live test request', async () => {
  const child = new EventEmitter(), outcomes = [], output = [];
  child.stdin = new EventEmitter();
  child.stdin.write = () => true;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const session = new CliWorkingSession({ entry: 'jade-cli.exe', spawn: () => child });
  const emit = (id, packet) => child.stdout.emit('data', Buffer.from(JSON.stringify({ id, ...packet }) + '\n'));
  const progress = { event: 'test.schemaCompleted', schema: 'Example', results: [
    { schema: 'Example', class: 'TestCase', method: 'testExample', status: 'passed' }
  ] };
  const request = session.request('test', {}, text => output.push(text), event => outcomes.push(event));
  const other = session.request('doctor', {}, undefined, () => assert.fail('Progress reached a different command'));
  emit(other.id, progress);
  emit(request.id + 50, progress);
  emit(request.id, { event: 'output', text: JSON.stringify(progress) });
  emit(request.id, progress);
  const terminal = { event: 'result', result: { passed: true, code: 0 } };
  emit(request.id, terminal);
  emit(other.id, terminal);
  await Promise.all([request.promise, other.promise]);
  emit(request.id, progress);
  child.emit('close', 0);
  assert.deepEqual(outcomes, [{ id: request.id, ...progress }]);
  assert.deepEqual(output, [JSON.stringify(progress)]);
});

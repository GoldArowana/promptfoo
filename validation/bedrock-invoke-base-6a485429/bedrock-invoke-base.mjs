import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const model = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const missingReason = 'Provider did not supply stop/finish reason';
const scenarios = [
  { name: 'truncated', stopReason: 'max_tokens', expected: 'length' },
  { name: 'natural', stopReason: 'end_turn', expected: 'stop' },
  { name: 'provider-reason-absent', expected: 'stop' },
  { name: 'ordinary-output-positive-control', stopReason: 'end_turn' },
];
const questions = new Map(scenarios.map((scenario) => [`probe ${scenario.name}`, scenario]));
const requestCounts = new Map();
const serverErrors = [];
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.socket.localAddress, '127.0.0.1');
    assert.equal(request.socket.remoteAddress, '127.0.0.1');
    assert.equal(request.method, 'POST');
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    assert.equal(decodeURIComponent(path), `/model/${model}/invoke`);
    assert.match(request.headers.authorization ?? '', /Credential=offline-fixture-key\//);
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
    const prompt = body.messages[0].content[0].text;
    const scenario = questions.get(prompt);
    assert.ok(scenario, 'unrecognized fixture prompt');
    requestCounts.set(scenario.name, (requestCounts.get(scenario.name) ?? 0) + 1);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: `fixture-${scenario.name}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: `fixture response ${scenario.name}` }],
      stop_reason: scenario.stopReason,
      stop_sequence: null,
      usage: { input_tokens: 9, output_tokens: 4 },
    }));
  } catch (error) {
    serverErrors.push(String(error));
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ message: 'fixture rejected invalid request' }));
  }
});

const scratch = await mkdtemp(join(tmpdir(), 'promptfoo-bedrock-invoke-'));
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const configFile = join(scratch, 'promptfooconfig.json');
  const resultFile = join(scratch, 'output.json');
  await writeFile(configFile, JSON.stringify({
    prompts: ['{{question}}'],
    providers: [{
      id: `bedrock:${model}`,
      config: {
        region: 'us-east-1',
        endpoint,
        accessKeyId: 'offline-fixture-key',
        secretAccessKey: 'offline-fixture-secret',
        max_tokens: 16,
      },
    }],
    tests: scenarios.map(({ name, expected }) => ({
      description: name,
      vars: { question: `probe ${name}` },
      assert: [
        { type: 'contains', value: `fixture response ${name}` },
        ...(expected ? [{ type: 'finish-reason', value: expected }] : []),
      ],
    })),
  }));
  const child = spawn('npm', [
    'run', 'local', '--', 'eval', '-c', configFile, '--no-cache',
    '--max-concurrency', '1', '--no-table', '-o', resultFile,
  ], {
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH,
      LANG: 'C.UTF-8',
      HOME: scratch,
      TMPDIR: scratch,
      CI: 'true',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_BEDROCK_MAX_RETRIES: '1',
      PROMPTFOO_CONFIG_DIR: join(scratch, 'app'),
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
      PROMPTFOO_DISABLE_UPDATE: 'true',
      PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
      PROMPTFOO_DISABLE_SHARING: 'true',
      PROMPTFOO_FAILED_TEST_EXIT_CODE: '100',
    },
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.deepEqual(serverErrors, []);
  assert.equal(code, 100, 'expected the explicit assertion-failure CLI exit code');
  const parsed = JSON.parse(await readFile(resultFile, 'utf8'));
  const results = parsed.results.results;
  assert.equal(results.length, scenarios.length);
  const observed = [];
  for (const scenario of scenarios) {
    const { name, stopReason, expected } = scenario;
    const output = `fixture response ${name}`;
    const matches = results.filter((row) => row.response?.output === output);
    assert.equal(matches.length, 1, `expected exactly one output for ${name}`);
    const [row] = matches;
    assert.equal(requestCounts.get(name), 1);
    assert.equal(row.response.finishReason, undefined);
    assert.equal(row.success, expected === undefined);
    const components = row.gradingResult.componentResults;
    assert.deepEqual(components.map(({ pass }) => pass), expected ? [true, false] : [true]);
    if (expected) {
      assert.equal(components[1].reason, missingReason);
    }
    observed.push({
      name, stopReason: stopReason ?? null, expected: expected ?? null,
      finishReason: row.response.finishReason ?? null, success: row.success,
      reasons: components.map(({ reason }) => reason),
    });
  }
  assert.equal(requestCounts.size, scenarios.length);
  console.log(JSON.stringify({ actualCliExit: code, loopbackRequests: scenarios.length, observed }));
  console.log('PROMPTFOO_EXACT_CLI_BASE_OMISSION_REPRODUCED');
} finally {
  server.closeAllConnections();
  if (server.listening) {
    server.close();
    await once(server, 'close');
  }
  await rm(scratch, { recursive: true, force: true });
}

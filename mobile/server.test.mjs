import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { get as rawGet } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from './server.mjs';

test('paired requests, streaming, approvals, cancellation, network retries and restart', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'trianon-bridge-test-'));
  const key = 'random-for-test-only-abcd-0123456789';
  const options = { port: 0, key, dataDir };
  let prompts = 0;
  let receivedModel;
  const adapters = {
    discoverAgents: async () => [{ id: 'test', name: 'Test', installed: true, mode: 'chat', models: ['example/model'] }],
    async startAgent(_agent, { onText, onApproval, model }) {
      receivedModel = model;
      let finish;
      return {
        async prompt(text) {
          prompts++;
          onText('第');
          onText('一段');
          if (text === 'approve') {
            const option = await onApproval({ id: 'a', description: 'test tool', options: [{ id: 'no', label: '拒绝' }] });
            onText('审批 ' + option);
          }
          if (text === 'wait') await new Promise(resolve => { finish = resolve; });
        },
        cancel() { finish?.(); }, close() { finish?.(); },
      };
    },
  };
  let bridge = await startServer(options, adapters);
  t.after(async () => {
    await bridge.close();
    await rm(dataDir, { force: true, recursive: true });
  });
  function get(route, headers = {}) { return fetch(bridge.origin + route, { headers }); }
  const auth = { Authorization: 'Bearer ' + key };
  function post(route, data, id) {
    const headers = { ...auth, 'Content-Type': 'application/json' };
    if (id) headers['Idempotency-Key'] = id;
    return fetch(bridge.origin + route, { method: 'POST', headers, body: JSON.stringify(data) });
  }
  async function session(status) {
    for (let n = 0; n < 100; n++) {
      const item = (await (await get('/api/state', auth)).json()).sessions[0];
      if (item?.status === status) return item;
      await delay(10);
    }
    assert.fail('Status never reached ' + status);
  }
  assert.equal((await get('/api/state')).status, 401);
  const originalTag = (await get('/api/state', auth)).headers.get('etag');
  assert.ok(originalTag);
  assert.equal((await get('/api/state', { ...auth, 'If-None-Match': originalTag })).status, 304);
  assert.equal((await get('/api/state', { 'If-None-Match': originalTag })).status, 401);
  assert.equal((await get('/api/state', { ...auth, Origin: 'https://another.test' })).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    rawGet(bridge.origin + '/api/state', { headers: { ...auth, Host: 'another.test' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await get('/server.mjs')).status, 404);
  assert.equal((await get('/')).status, 200);
  const link = { agentId: 'kimi', title: '示例链接', url: 'https://code-rc.kimi.com/devices/documentation-example/' };
  for (const invalid of ['https://code-rc.kimi.com.example.org/', 'https://code-rc.kimi.com:1234/', 'https://x@code-rc.kimi.com/', 'http://code-rc.kimi.com/']) {
    assert.equal((await post('/api/remote-links', { ...link, url: invalid })).status, 400);
  }
  const { id: linkId } = await (await post('/api/remote-links', link)).json();
  assert.equal((await (await post('/api/remote-links', link)).json()).id, linkId);
  assert.equal((await (await get('/api/state', auth)).json()).remoteLinks.length, 1);
  const input = { agentId: 'test', text: 'approve', model: 'example/model' };
  assert.equal((await post('/api/sessions', { ...input, model: 'missing' })).status, 400);
  const [one, two] = await Promise.all([post('/api/sessions', input, 'first-request'), post('/api/sessions', input, 'first-request')]);
  assert.deepEqual([one.status, two.status].sort(), [200, 201]);
  const { id } = await one.json();
  assert.equal(id, (await two.json()).id);
  const route = '/api/sessions/' + id;
  const { messages, approval } = await session('approval');
  assert.equal(receivedModel, input.model);
  assert.equal((await get('/api/state', { ...auth, 'If-None-Match': originalTag })).status, 200);
  assert.equal(messages[1].text, '第一段');
  assert.equal((await post(route + '/messages', { text: 'busy' })).status, 409);
  assert.equal((await post(route + '/approve', { approvalId: 'stale', optionId: 'no' })).status, 409);
  assert.equal((await post(route + '/approve', { approvalId: approval.id, optionId: 'no' })).status, 200);
  assert.equal((await session('idle')).messages.at(-1).text, '审批 no');
  assert.equal((await post(route + '/messages', { text: 'wait' }, 'second-request')).status, 200);
  await session('running');
  assert.equal((await post(route + '/messages', { text: 'wait' }, 'second-request')).status, 200);
  assert.equal(prompts, 2);
  assert.equal((await post(route + '/cancel', {})).status, 200);
  await session('cancelled');
  await bridge.close();
  bridge = await startServer(options, adapters);
  assert.equal((await session('archived')).id, id);
  assert.deepEqual((await (await get('/api/state', auth)).json()).remoteLinks, [{ id: linkId, ...link }]);
  assert.equal((await post('/api/remote-links/' + linkId + '/remove', {})).status, 200);
  assert.equal((await (await get('/api/state', auth)).json()).remoteLinks.length, 0);
  assert.equal((await post(route + '/messages', { text: 'new' })).status, 409);
  assert.equal((await post('/api/sessions', input, 'first-request')).status, 200);
  assert.equal(prompts, 2);
});

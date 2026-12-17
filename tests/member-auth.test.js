import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppServer } from '../server.js';
import { createMemberAuth, memberAuthFromEnv } from '../lib/member-auth.js';

const start = '/api/member-auth/start';
const callback = '/api/member-auth/callback';
const logout = '/api/member-auth/sign-out';
const identity = '/api/member-auth/session';
const password = 'test-fixture-key-not-for-production-509a';
const cookieValue = (response, key) => response.headers.getSetCookie().find(value => value.startsWith(key + '='))?.split(';')[0];

async function fixture(t, enabled = true) {
  const dir = await mkdtemp(join(tmpdir(), 'temple-auth-'));
  let handler, issued, used = false;
  const server = createAppServer({ dataFile: join(dir, 'roster.json'), adminPin: 'test-only-pin', blobToken: '',
    memberAuth: enabled ? (...args) => handler(...args) : null });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  handler = createMemberAuth({ origin, password, provider: {
    async start(input) {
      issued = input;
      return new URL('https://accounts.google.com/example?state=' + input.state);
    },
    async finish({callbackUrl, flow}) {
      assert.equal(callbackUrl.origin, origin);
      assert.equal(flow.nonce, issued.nonce);
      assert.equal(flow.state, issued.state);
      assert.ok(flow.verifier);
      if (used || callbackUrl.searchParams.get('code') !== 'test-code') throw new Error('Invalid code');
      used = true;
      return { sub: 'identity-not-stored', name: ' Sample   Rider ', email: 'not-used@example.com' };
    }
  } });
  const request = (path, init = {}) => fetch(origin + path, { redirect: 'manual', ...init });
  return { request, origin, issued: () => issued };
}

test('optional sign-in is disabled without complete configuration and leaves guest state available', async (t) => {
  assert.equal(memberAuthFromEnv({}), null);
  const {request} = await fixture(t, false);
  assert.equal((await request(identity)).status, 404);
  assert.equal((await request('/api/state')).status, 200);
});

test('signed-in session only exposes a suggested name; no roster writes or organizer privileges', async (t) => {
  const { request, origin, issued } = await fixture(t);
  const before = await (await request('/api/state')).json();
  assert.deepEqual(await (await request(identity)).json(), {signedIn: false, name: ''});
  const begin = await request(start + '?from=' + encodeURIComponent('#session/example-12'), {method: 'POST', headers: {origin}});
  assert.equal(begin.status, 200);
  assert.equal(new URL((await begin.json()).authorizationUrl).origin, 'https://accounts.google.com');
  assert.equal(issued().redirect, origin + callback);
  assert.match(issued().codeChallenge, /^[\w-]{43}$/);
  const flow = cookieValue(begin, 'temple-member-flow');
  assert.ok(flow);
  assert.match(begin.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  const path = callback + '?code=test-code&state=' + issued().state;
  const end = await request(path, {headers: {cookie: flow}});
  assert.equal(end.headers.get('location'), '/#session/example-12');
  assert.equal(end.headers.get('referrer-policy'), 'no-referrer');
  const session = cookieValue(end, 'temple-member-session');
  const me = await request(identity, {headers: {cookie: session}});
  assert.equal(me.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await me.json(), {signedIn: true, name: 'Sample Rider'});
  const admin = await request('/api/trips', {method: 'POST', headers: {cookie: session}, body: '{}'});
  assert.equal(admin.status, 401);
  assert.deepEqual(await (await request('/api/state', {headers: {cookie: session}})).json(), before);
  const replay = await request(path, {headers: {cookie: flow}});
  assert.match(replay.headers.get('location'), /^\/\?memberLogin=failed/);
  assert.equal(cookieValue(replay, 'temple-member-session'), undefined);
  const signedOut = await request(logout, {method: 'POST', headers: {origin, cookie: session}});
  assert.equal(cookieValue(signedOut, 'temple-member-session'), 'temple-member-session=');
  assert.deepEqual(await (await request(identity, {headers: {cookie: 'temple-member-session=forged'}})).json(), {signedIn: false, name: ''});
});

test('login mutations require same origin, invalid callbacks fail, and unsafe return destinations are discarded', async (t) => {
  const { request, origin, issued } = await fixture(t);
  assert.equal((await request(start)).status, 405);
  assert.equal((await request(start, {method: 'POST', headers: {origin: 'https://example.com'}})).status, 403);
  assert.equal((await request(logout, {method: 'POST'})).status, 403);
  const begin = await request(start + '?from=' + encodeURIComponent('//example.com'), {method: 'POST', headers: {origin}});
  const flow = cookieValue(begin, 'temple-member-flow');
  for (const [params, cookie] of [
    ['code=test-code&state=wrong', flow], ['code=test-code&state=' + issued().state, ''],
    ['error=access_denied&state=' + issued().state, flow]
  ]) {
    const result = await request(callback + '?' + params, {headers: {cookie}});
    assert.equal(result.headers.get('location'), '/?memberLogin=failed');
    assert.equal(cookieValue(result, 'temple-member-session'), undefined);
  }
  assert.equal((await request(callback + '?code=test-code&state=' + issued().state, {headers: {cookie: flow}})).headers.get('location'), '/');
});

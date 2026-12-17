import * as oidc from 'openid-client';
import { sealData, unsealData } from 'iron-session';

const CALLBACK = '/api/member-auth/callback';
const FLOW_TTL = 300;
const SESSION_TTL = 7 * 24 * 60 * 60;

export function memberAuthFromEnv(env = process.env) {
  const { TEMPLE_LOGIN_ORIGIN: origin, TEMPLE_GOOGLE_CLIENT_ID: clientId,
    TEMPLE_GOOGLE_CLIENT_SECRET: clientSecret, TEMPLE_LOGIN_SESSION_SECRET: password } = env;
  if (!origin || !clientId || !clientSecret || !password || password.length < 32) return null;
  try {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) return null;
  } catch { return null; }
  return createMemberAuth({ origin, password, provider: google({ clientId, clientSecret }) });
}

function google({ clientId, clientSecret }) {
  let discovery;
  function config() {
    discovery ??= oidc.discovery(new URL('https://accounts.google.com'), clientId, clientSecret, undefined,
      { execute: [oidc.enableNonRepudiationChecks], timeout: 8 })
      .catch(error => { discovery = undefined; throw error; });
    return discovery;
  }
  return {
    async start({ redirect, codeChallenge, nonce, state }) {
      return oidc.buildAuthorizationUrl(await config(), {
        redirect_uri: redirect, scope: 'openid profile', prompt: 'select_account',
        code_challenge: codeChallenge, code_challenge_method: 'S256', nonce, state
      });
    },
    async finish({ callbackUrl, flow }) {
      const tokens = await oidc.authorizationCodeGrant(await config(), callbackUrl, {
        pkceCodeVerifier: flow.verifier, expectedNonce: flow.nonce, expectedState: flow.state, idTokenExpected: true
      });
      return tokens.claims();
    }
  };
}

function returnHash(value) {
  return /^#(?:week|session\/[A-Za-z0-9_-]{1,100})$/.test(value ?? '') ? value : '';
}

export function createMemberAuth({ origin, password, provider }) {
  const parsed = new URL(origin);
  const secure = parsed.protocol === 'https:';
  const prefix = secure ? '__Host-' : '';
  const flowName = prefix + 'temple-member-flow';
  const sessionName = prefix + 'temple-member-session';
  const cookie = (name, value, seconds) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  async function read(request, name, kind, ttl) {
    const value = (request.headers.cookie || '').split(';').map(v => v.trim())
      .find(v => v.startsWith(name + '='))?.slice(name.length + 1);
    if (!value || value.length > 4000) return null;
    const data = await unsealData(value, { password, ttl }).catch(() => null);
    return data?.kind === kind && Number.isSafeInteger(data.expires) && data.expires > Date.now() ? data : null;
  }
  function send(response, status, headers = {}, body = '') {
    response.writeHead(status, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers });
    response.end(body);
  }
  function json(response, status, data, headers = {}) {
    send(response, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(data));
  }
  const redirect = (response, to, cookies = []) => send(response, 303, { Location: String(to), 'Set-Cookie': cookies });

  return async function memberAuth(request, response, url) {
    const host = request.headers.host;
    if (host !== parsed.host) return json(response, 404, { error: 'Sign-in is not available at this address.' });
    const route = url.pathname.split('/').pop();
    if (route === 'session' && request.method === 'GET') {
      const session = await read(request, sessionName, 'session', SESSION_TTL);
      return json(response, 200, { signedIn: Boolean(session), name: session?.name || '' });
    }
    if (route === 'callback' && request.method === 'GET') {
      const flow = await read(request, flowName, 'flow', FLOW_TTL);
      const clear = cookie(flowName, '', 0);
      const fail = () => redirect(response, '/?memberLogin=failed' + returnHash(flow?.hash), [clear]);
      if (!flow || !url.searchParams.get('code') || url.searchParams.get('state') !== flow.state) return fail();
      try {
        const claims = await provider.finish({ callbackUrl: new URL(CALLBACK + url.search, origin), flow });
        if (!claims?.sub) return fail();
        const name = String(claims.name ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 80);
        const value = await sealData({ kind: 'session', name, expires: Date.now() + SESSION_TTL * 1000 },
          { password, ttl: SESSION_TTL });
        return redirect(response, '/' + returnHash(flow.hash), [clear, cookie(sessionName, value, SESSION_TTL)]);
      } catch { return fail(); }
    }
    if (request.method !== 'POST' || !['start', 'sign-out'].includes(route)) return json(response, 405, { error: 'Method not allowed.' });
    if (request.headers.origin !== origin) return json(response, 403, { error: 'Open Temple Ride to sign in or out.' });
    if (route === 'sign-out') {
      return json(response, 200, { signedIn: false }, { 'Set-Cookie': [cookie(sessionName, '', 0), cookie(flowName, '', 0)] });
    }
    try {
      const verifier = oidc.randomPKCECodeVerifier();
      const flow = { kind: 'flow', verifier, nonce: oidc.randomNonce(), state: oidc.randomState(),
        hash: returnHash(url.searchParams.get('from')), expires: Date.now() + FLOW_TTL * 1000 };
      const to = await provider.start({ redirect: origin + CALLBACK, codeChallenge: await oidc.calculatePKCECodeChallenge(verifier),
        nonce: flow.nonce, state: flow.state });
      const value = await sealData(flow, { password, ttl: FLOW_TTL });
      return json(response, 200, { authorizationUrl: String(to) }, { 'Set-Cookie': [cookie(flowName, value, FLOW_TTL)] });
    } catch {
      return json(response, 503, { error: 'Sign-in is temporarily unavailable.' });
    }
  };
}

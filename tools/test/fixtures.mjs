// Synthetic identities and in-memory stand-ins for the room server and the GitHub API.
import { createHash, randomBytes } from 'node:crypto';
import { emptyState } from '../night.mjs';

export const BASE = 'a'.repeat(40);
export const BASE_TREE = '7'.repeat(40);
export const REPO = 'digdagdac/agentpeerchat-pr-sandbox';
export const REPO_ID = 1512495837;
export const HUB_TOKEN = 'marker-hub-credential-0001';
export const GITHUB_TOKEN = 'marker-github-credential-0002';
export const config = { url: 'https://hub.test', room: 'thr_room', owner: 'hum_owner', author: 'agt_author', reviewer: 'agt_reviewer' };
export const NOW = Date.parse('2026-12-31T00:00:00.000Z');

export const baseFiles = {
  'src/sum.mjs': 'export function sum(left, right) {\n  return left + right;\n}\n',
  'test/sum.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { sum } from '../src/sum.mjs';

test('adds two positive integers', () => {
  assert.equal(sum(7, 5), 12);
});

test('adding a negative integer can cross zero', () => {
  assert.equal(sum(2, -5), -3);
});
`
};
export const goodFiles = {
  'src/sum.mjs': `export function sum(left, right) {
  if (!Number.isInteger(left) || !Number.isInteger(right)) {
    throw new TypeError('sum expects two integers');
  }
  return left + right;
}
`,
  'test/sum.test.mjs': `${baseFiles['test/sum.test.mjs']}
test('rejects a fractional number', () => {
  assert.throws(() => sum(1.5, 2), TypeError);
});

test('rejects a numeric string', () => {
  assert.throws(() => sum('1', 2), TypeError);
});
`
};
export const answer = (files = goodFiles, over = {}) => JSON.stringify({ apc_pr: 1, base: BASE, files, ...over });
export const requestText = (base = BASE) => `@Grok bot Duet, please do this work.\nAPC-PR base=${base}\nReject non-integers.`;

const reply = (status, data) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

export function mockHub({ summary = answer(), task = {}, submission = {}, message = {}, tasks, ledgerState = emptyState(1), ledgerRaw = null } = {}) {
  const hub = {
    log: [], posts: new Map(), testGrants: new Map(), ledgerState, ledgerRaw,
    lose: null, override: null, me: { id: 'agt_publisher', kind: 'agent', can_invite_agents: 0, can_help_owner_login: 0 },
    task: {
      id: 'tsk_one', seq: 7, room_id: config.room, kind: 'grok-duet-auto', status: 'done', guarded: 1, attempt: 1,
      assignee_id: config.author, reviewer_id: config.reviewer, active_submission_id: 'sub_one', source_message_id: 'msg_one',
      finished_at: new Date(NOW - 60_000).toISOString(), ...task
    },
    submission: { id: 'sub_one', attempt: 1, author_id: config.author, recorded_by: null, summary, review_status: 'approved', reviewed_by: config.reviewer, ...submission },
    message: { id: 'msg_one', thread_id: config.room, sender_id: config.owner, type: 'text', content: requestText(), ...message },
    get writes() { return hub.log.filter(r => r.method !== 'GET'); }
  };
  hub.fetch = async (url, init = {}) => {
    const { pathname, searchParams, origin } = new URL(url), method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    hub.log.push({ method, path: pathname, headers: init.headers, body });
    if (origin !== config.url || init.redirect !== 'error') throw Error('unexpected target or redirect mode');
    const forced = hub.override?.(method, pathname);
    if (forced) return forced;
    const authHeader = init.headers.Authorization ?? init.headers.authorization ?? '';
    const publisherRoute = pathname.startsWith('/api/v1/publisher/');
    if (!publisherRoute && authHeader !== `Bearer ${HUB_TOKEN}`) return reply(401, { error: { code: 'unauthorized' } });
    if (pathname === '/api/v1/me') return reply(200, { principal: hub.me });
    if (pathname === '/api/v1/publisher/night/state' && method === 'GET') {
      if (authHeader !== `Bearer ${HUB_TOKEN}`) return reply(403, { error: { code: 'hub_denied' } });
      if (hub.ledgerRaw !== null) return new Response(hub.ledgerRaw, { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(`${JSON.stringify(hub.ledgerState)}\n`, {
        status: 200, headers: { 'content-type': 'application/json', 'X-State-Version': String(hub.ledgerState._stateVersion ?? 0) }
      });
    }
    if (pathname === '/api/v1/publisher/night/state' && method === 'PUT') {
      if (authHeader !== `Bearer ${HUB_TOKEN}`) return reply(403, { error: { code: 'hub_denied' } });
      const ifMatch = init.headers['If-Match'] ?? init.headers['if-match'];
      if (ifMatch === undefined || !/^\d+$/.test(String(ifMatch))) return reply(412, { error: { code: 'state_unavailable' } });
      const expected = Number(ifMatch);
      const current = hub.ledgerState._stateVersion ?? 0;
      if (expected !== current) return reply(409, { error: { code: 'state_unavailable' } });
      hub.ledgerState = JSON.parse(init.body);
      hub.ledgerState._stateVersion = current + 1;
      hub.ledgerState._hubLedger = true;
      return new Response(null, { status: 204, headers: { 'X-State-Version': String(hub.ledgerState._stateVersion) } });
    }
    if (pathname === '/api/v1/publisher/night/caps' && method === 'GET') {
      if (!hub.ledgerState?.night) return reply(404, { error: { code: 'not_found' } });
      return reply(200, {
        schedule_active: true,
        published: hub.ledgerState.published ?? 0,
        attempts: hub.ledgerState.attempts ?? 0,
        recoveries: hub.ledgerState.recoveries ?? 0,
        manual_publish_allowed: false
      });
    }
    if (pathname === '/api/v1/publisher/night/permit/reserve' && method === 'POST') {
      if ((hub.ledgerState.published ?? 0) >= 3) return reply(409, { error: { code: 'state_unavailable' } });
      hub.ledgerState.published = (hub.ledgerState.published ?? 0) + 1;
      return reply(200, { permit_id: 'pat_mock', published: hub.ledgerState.published, state_version: 1 });
    }
    if (pathname.match(/^\/api\/v1\/publisher\/night\/permit\/(confirm|uncertain)$/) && method === 'POST') {
      return reply(200, { permit_id: body?.permit_id ?? 'pat_mock', status: pathname.endsWith('confirm') ? 'confirmed' : 'uncertain' });
    }
    if (pathname === '/api/v1/publisher/test-grants' && method === 'POST') {
      if (authHeader !== `Bearer ${HUB_TOKEN}`) return reply(403, { error: { code: 'hub_denied' } });
      const ref = randomBytes(16).toString('hex');
      hub.testGrants.set(ref, { ...body, used: false, oidcVerified: false, oidcRunId: null, runClaimed: false, claimSecret: null });
      return reply(201, { ref });
    }
    if (pathname.match(/^\/api\/v1\/publisher\/test-grants\/[^/]+\/redeem$/) && method === 'POST') {
      const ref = pathname.split('/').at(-2);
      const grant = hub.testGrants.get(ref);
      const auth = init.headers?.Authorization ?? init.headers?.authorization ?? '';
      if (!auth.startsWith('Bearer ') || auth.includes(HUB_TOKEN)) return reply(403, { error: { code: 'hub_denied' } });
      if (!grant || grant.used || grant.oidcVerified) return reply(grant ? 410 : 404);
      if (body?.digest !== grant.digest) return reply(409);
      grant.oidcVerified = true;
      grant.oidcRunId = 'stub-run';
      grant.claimSecret = randomBytes(32).toString('hex');
      return reply(200, { verified: true, digest: grant.digest, claim_secret: grant.claimSecret });
    }
    if (pathname.match(/^\/api\/v1\/publisher\/test-grants\/[^/]+\/claim-run$/) && method === 'POST') {
      const ref = pathname.split('/').at(-2);
      const grant = hub.testGrants.get(ref);
      const claimAuth = init.headers?.Authorization ?? init.headers?.authorization ?? '';
      const claimSecret = /^Bearer (\S+)$/.exec(claimAuth)?.[1] ?? '';
      if (!grant || !grant.oidcVerified || grant.runClaimed || !grant.claimSecret || claimSecret !== grant.claimSecret) {
        return reply(claimSecret ? 403 : 401, { error: { code: claimSecret ? 'hub_denied' : 'unauthorized' } });
      }
      if (body?.digest !== grant.digest) return reply(409);
      grant.runClaimed = true;
      grant.used = true;
      return reply(200, { digest: grant.digest, payload: grant.payload });
    }
    if (pathname.startsWith('/api/v1/publisher/test-grants/') && method === 'GET') {
      if (authHeader !== `Bearer ${HUB_TOKEN}`) return reply(403, { error: { code: 'hub_denied' } });
      const ref = pathname.split('/').pop();
      const grant = hub.testGrants.get(ref);
      if (!grant || grant.used || grant.oidcVerified) return reply(grant ? 410 : 404);
      grant.used = true;
      return reply(200, { digest: grant.digest, payload: grant.payload });
    }
    if (pathname === `/api/v1/threads/${config.room}/tasks`) return reply(200, { items: tasks?.map(t => ({ ...hub.task, ...t })) ?? [hub.task] });
    if (pathname === `/api/v1/threads/${config.room}/workroom`) {
      const lead = { principal_id: 'agt_lead', delegated_policy: { remaining: 1 } };
      if (searchParams.get('task_after') !== String(hub.task.seq - 1)) return reply(200, { tasks: [], lead });
      return reply(200, {
        tasks: [{ ...hub.task, submissions: [{ ...hub.submission, id: 'sub_old', attempt: 0, review_status: 'changes_requested' }, hub.submission] }],
        lead
      });
    }
    if (pathname.startsWith('/api/v1/messages/') && method === 'GET') return reply(200, { message: { ...hub.message, id: pathname.split('/').at(-1) } });
    if (pathname === '/api/v1/messages' && method === 'POST') {
      const key = init.headers['Idempotency-Key'], known = hub.posts.get(key);
      if (known) return known === init.body ? reply(200, { message: {}, replayed: true }) : reply(409, { error: { code: 'idempotency_conflict' } });
      hub.posts.set(key, init.body);
      if (hub.lose === 'reply') { hub.lose = null; throw TypeError('fetch failed'); }
      return reply(201, { message: {} });
    }
    return reply(404, {});
  };
  return hub;
}

const oid = value => createHash('sha1').update(JSON.stringify(value)).digest('hex');
export const BOT = { login: 'github-actions[bot]', id: 41898282, type: 'Bot' };

export function mockGithub({ main = BASE, author = BOT } = {}) {
  const gh = {
    log: [], main, refs: new Map(), commits: new Map(), trees: new Set([BASE_TREE]), pulls: [], lose: null, override: null,
    get writes() { return gh.log.filter(r => r.method !== 'GET'); }
  };
  const root = `/repos/${REPO}`;
  gh.fetch = async (url, init = {}) => {
    const { pathname, searchParams, origin } = new URL(url), method = init.method ?? 'GET', path = pathname.slice(root.length);
    const body = init.body ? JSON.parse(init.body) : undefined;
    gh.log.push({ method, path, headers: init.headers, body });
    if (origin !== 'https://api.github.com' || !pathname.startsWith(root) || init.redirect !== 'error') throw Error('unexpected target or redirect mode');
    if (init.headers.Authorization !== `Bearer ${GITHUB_TOKEN}`) return reply(401, {});
    const forced = gh.override?.(method, path, gh);
    if (forced) return forced;
    const done = (name, status, data) => {
      if (gh.lose === name) { gh.lose = null; throw TypeError('fetch failed'); }
      return reply(status, data);
    };
    if (method === 'GET' && path === '/git/ref/heads/main') return reply(200, { object: { type: 'commit', sha: gh.main } });
    if (method === 'GET' && path.startsWith('/git/ref/heads/')) {
      const sha = gh.refs.get(path.slice('/git/ref/heads/'.length));
      return sha ? reply(200, { object: { type: 'commit', sha } }) : reply(404, {});
    }
    if (method === 'GET' && path === `/git/commits/${BASE}`) return reply(200, { sha: BASE, tree: { sha: BASE_TREE }, parents: [] });
    if (method === 'POST' && path === '/git/trees') {
      if (!gh.trees.has(body.base_tree)) return reply(422, {});   // a commit is not a tree
      const sha = oid(body);
      gh.trees.add(sha);
      return done('tree', 201, { sha });
    }
    if (method === 'POST' && path === '/git/commits') {
      if (!gh.trees.has(body.tree)) return reply(422, {});
      const sha = oid([body, gh.commits.size]);
      gh.commits.set(sha, { sha, tree: { sha: body.tree }, parents: body.parents.map(p => ({ sha: p })), message: body.message });
      return done('commit', 201, gh.commits.get(sha));
    }
    if (method === 'GET' && path.startsWith('/git/commits/')) return reply(200, gh.commits.get(path.split('/').at(-1)));
    if (method === 'POST' && path === '/git/refs') {
      const name = body.ref.slice('refs/heads/'.length);
      if (gh.refs.has(name)) return reply(422, {});
      gh.refs.set(name, body.sha);
      return done('ref', 201, { ref: body.ref, object: { sha: body.sha } });
    }
    if (method === 'GET' && path === '/pulls') return reply(200, gh.pulls.filter(p => `digdagdac:${p.head.ref}` === searchParams.get('head')));
    if (method === 'POST' && path === '/pulls') {
      const pull = { number: gh.pulls.length + 13, state: 'open', draft: body.draft, title: body.title, body: body.body, user: author,
        head: { ref: body.head, sha: gh.refs.get(body.head), repo: { id: REPO_ID } }, base: { ref: body.base, repo: { id: REPO_ID } } };
      gh.pulls.push(pull);
      return done('pull', 201, pull);
    }
    return reply(404, {});
  };
  return gh;
}

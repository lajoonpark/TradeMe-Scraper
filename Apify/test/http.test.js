import test from 'node:test';
import assert from 'node:assert/strict';
import { getJson, Semaphore, AuthError } from '../src/http.js';

function fakeResponse(statusCode, bodyText, headers = {}) {
  return {
    statusCode,
    headers,
    body: {
      async text() {
        return bodyText;
      },
    },
  };
}

test('getJson sends Referer header, filters empty params, and parses JSON', async () => {
  let seenUrl;
  let seenHeaders;
  const requester = async (url, opts) => {
    seenUrl = url;
    seenHeaders = opts.headers;
    return fakeResponse(200, JSON.stringify({ TotalCount: 1 }));
  };

  const data = await getJson('/v1/search/general.json', {
    requester,
    params: { search_string: 'iphone', empty: '', skipped: null, missing: undefined },
  });
  assert.deepEqual(data, { TotalCount: 1 });
  assert.equal(seenHeaders.referer, 'https://www.trademe.co.nz/');
  assert.equal(seenUrl, 'https://api.trademe.co.nz/v1/search/general.json?search_string=iphone');
});

test('getJson throws AuthError immediately on 401/403 without retrying', async () => {
  let calls = 0;
  const requester401 = async () => {
    calls += 1;
    return fakeResponse(401, 'Requires credentials');
  };

  await assert.rejects(
    getJson('/v1/search/general.json', { requester: requester401 }),
    (err) => err instanceof AuthError && err.status === 401,
  );
  assert.equal(calls, 1);

  calls = 0;
  const requester403 = async () => {
    calls += 1;
    return fakeResponse(403, 'Forbidden');
  };
  await assert.rejects(
    getJson('/v1/Listings/123.json', { requester: requester403 }),
    (err) => err instanceof AuthError && err.status === 403,
  );
  assert.equal(calls, 1);
});

test('getJson returns null on 404 and retries transient 500/bad JSON/stream errors', async () => {
  assert.equal(await getJson('/v1/Listings/999.json', { requester: async () => fakeResponse(404, 'Not Found') }), null);

  let attempts = 0;
  const requester = async () => {
    attempts += 1;
    if (attempts === 1) return fakeResponse(500, 'oops');
    if (attempts === 2) return fakeResponse(200, '{bad-json');
    if (attempts === 3) {
      return {
        statusCode: 200,
        headers: {},
        body: {
          async text() {
            throw new Error('Premature close');
          },
        },
      };
    }
    return fakeResponse(200, JSON.stringify({ recovered: true }));
  };

  const result = await getJson('/v1/search/general.json', { requester });
  assert.deepEqual(result, { recovered: true });
  assert.equal(attempts, 4);
});

test('getJson respects AbortSignal and Semaphore bounds concurrency', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stopped early'));
  await assert.rejects(
    getJson('/v1/search/general.json', { requester: async () => fakeResponse(200, '{}'), signal: controller.signal }),
    /stopped early/,
  );

  const sem = new Semaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      sem.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);
});

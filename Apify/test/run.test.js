import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from '../src/run.js';
import { AuthError } from '../src/http.js';
import { resetCaches } from '../src/category.js';
import { resetPlannerCaches } from '../src/planner.js';

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const categories = load('categories.json');
const areas = load('areas.json');
const baseRow = load('search-row.json');
const baseDetail = load('detail.json');

function makeRow(id, overrides = {}) {
  return {
    ...baseRow,
    ListingId: id,
    Title: `Item ${id}`,
    StartPrice: 100,
    BuyNowPrice: null,
    HasBuyNow: false,
    ...overrides,
  };
}

function makeDetail(id, overrides = {}) {
  return {
    ...baseDetail,
    ListingId: id,
    Title: `Item ${id}`,
    StartPrice: 100,
    BuyNowPrice: null,
    HasBuyNow: false,
    ...overrides,
  };
}

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async getValue(key) {
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    async setValue(key, value) {
      data.set(key, structuredClone(value));
    },
  };
}

test.beforeEach(() => {
  resetCaches();
  resetPlannerCaches();
});

test('enforces buyNowOnly, minPrice/maxPrice, and global deduplication', async () => {
  const rows = [
    makeRow(101, { HasBuyNow: true, BuyNowPrice: 150, StartPrice: 50 }),
    makeRow(102, { HasBuyNow: false, StartPrice: 150 }),
    makeRow(103, { HasBuyNow: true, BuyNowPrice: 50, StartPrice: 10 }),
    makeRow(104, { HasBuyNow: true, BuyNowPrice: 400, StartPrice: 100 }),
    makeRow(101, { HasBuyNow: true, BuyNowPrice: 150, StartPrice: 50 }),
  ];

  const apiClient = {
    async get(path) {
      if (path === '/v1/Categories.json') return categories;
      if (path === '/v1/tmareas.json') return areas;
      if (path === '/v1/search/general.json') return { TotalCount: rows.length, List: rows };
      return null;
    },
  };

  const pushed = [];
  const res = await run(
    { queries: ['laptop'], fetchDetails: false, buyNowOnly: true, minPrice: 100, maxPrice: 250 },
    { apiClient, pushData: async (items) => pushed.push(...items), setStatusMessage: () => {} },
  );

  assert.equal(res.pushed, 1);
  assert.equal(res.skippedFiltered, 3);
  assert.equal(res.skippedDuplicate, 1);
  assert.deepEqual(pushed.map((item) => item.listingId), ['101']);
});

test('never overshoots maxItems across concurrent descriptors', async () => {
  const apiClient = {
    async get(path, { params } = {}) {
      if (path === '/v1/Categories.json') return categories;
      if (path === '/v1/tmareas.json') return areas;
      if (path === '/v1/search/general.json') {
        const prefix = params.search_string === 'a' ? 1000 : 2000;
        const list = Array.from({ length: 10 }, (_, i) => makeRow(prefix + i));
        return { TotalCount: 10, List: list };
      }
      const id = Number(path.match(/(\d+)\.json$/)[1]);
      await new Promise((r) => setTimeout(r, id % 3 === 0 ? 5 : 1));
      return makeDetail(id);
    },
  };

  const pushed = [];
  const res = await run(
    { queries: ['a', 'b'], maxItems: 5, fetchDetails: true },
    { apiClient, pushData: async (items) => pushed.push(...items), setStatusMessage: () => {} },
  );

  assert.equal(res.pushed, 5);
  assert.equal(pushed.length, 5);
});

test('AuthError during detail enrichment aborts the run instead of swallowing errors', async () => {
  const apiClient = {
    async get(path) {
      if (path === '/v1/Categories.json') return categories;
      if (path === '/v1/tmareas.json') return areas;
      if (path === '/v1/search/general.json') return { TotalCount: 2, List: [makeRow(1), makeRow(2)] };
      throw new AuthError(path, 401, 'Unauthorized');
    },
  };

  await assert.rejects(
    run(
      { queries: ['iphone'], fetchDetails: true },
      { apiClient, pushData: async () => {}, setStatusMessage: () => {} },
    ),
    (err) => err instanceof AuthError && err.status === 401,
  );
});

test('skips remaining pages of an exhausted slice and supports district-only scope', async () => {
  const searchPagesCalled = [];
  const apiClient = {
    async get(path, { params } = {}) {
      if (path === '/v1/Categories.json') return categories;
      if (path === '/v1/tmareas.json') return areas;
      if (path === '/v1/search/general.json') {
        if (params.rows === 1) return { TotalCount: 15000, List: [] };
        searchPagesCalled.push(params.page);
        if (params.page === 1) return { TotalCount: 15000, List: [makeRow(501)] };
        return { TotalCount: 15000, List: [] };
      }
      return null;
    },
  };

  const pushed = [];
  const res = await run(
    { district: 'East Tamaki', fetchDetails: false, maxItems: 0 },
    { apiClient, pushData: async (items) => pushed.push(...items), setStatusMessage: () => {} },
  );

  assert.equal(res.pushed, 1);
  assert.ok(searchPagesCalled.length < 30, `expected exhausted slice to skip remaining pages, got ${searchPagesCalled.length}`);
  assert.ok(!searchPagesCalled.includes(20), `should not have requested page 20 after earlier pages were empty: ${searchPagesCalled}`);
});

test('incremental mode tracks NEW, UNCHANGED, UPDATED, REAPPEARED and prunes old entries', async () => {
  const store = memoryStore();
  let currentRows = [makeRow(1, { StartPrice: 100 }), makeRow(2, { StartPrice: 200 })];

  const apiClient = {
    async get(path) {
      if (path === '/v1/Categories.json') return categories;
      if (path === '/v1/tmareas.json') return areas;
      if (path === '/v1/search/general.json') return { TotalCount: currentRows.length, List: currentRows };
      return null;
    },
  };

  const runOnce = async (overrides = {}) => {
    const items = [];
    const stats = await run(
      { queries: ['bike'], fetchDetails: false, incrementalMode: true, maxItems: 50, ...overrides },
      { apiClient, stateStore: store, pushData: async (batch) => items.push(...batch), setStatusMessage: () => {} },
    );
    return { items, stats };
  };

  // Run 1: both NEW
  const r1 = await runOnce();
  assert.deepEqual(r1.items.map((x) => [x.listingId, x.changeType]), [
    ['1', 'NEW'],
    ['2', 'NEW'],
  ]);

  // Run 2 (even with different maxItems): 1 is UNCHANGED, 2 is UPDATED, plus seed stale entry to test pruning
  const [[stateKey, savedState]] = [...store.data.entries()];
  savedState['999'] = {
    fingerprint: 'old',
    firstSeenAt: '2020-01-01T00:00:00.000Z',
    lastSeenAt: '2020-01-01T00:00:00.000Z',
    active: false,
  };
  await store.setValue(stateKey, savedState);

  currentRows = [makeRow(1, { StartPrice: 100 }), makeRow(2, { StartPrice: 180 })];
  const r2 = await runOnce({ maxItems: 100 });
  assert.equal(r2.stats.skippedUnchanged, 1);
  assert.deepEqual(r2.items.map((x) => [x.listingId, x.changeType]), [['2', 'UPDATED']]);
  assert.equal(store.data.get(stateKey)['999'], undefined);

  // Run 3: listing 2 disappears completely
  currentRows = [makeRow(1, { StartPrice: 100 })];
  const r3 = await runOnce();
  assert.equal(r3.items.length, 0);
  assert.equal(store.data.get(stateKey)['2'].active, false);

  // Run 4: listing 2 reappears
  currentRows = [makeRow(1, { StartPrice: 100 }), makeRow(2, { StartPrice: 180 })];
  const r4 = await runOnce();
  assert.deepEqual(r4.items.map((x) => [x.listingId, x.changeType]), [['2', 'REAPPEARED']]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCategoryId, resolveRegion, resolveDistrict, resolveSuburb, resetCaches } from '../src/category.js';

const tree = {
  Number: 'Root',
  Subcategories: [
    {
      Number: '0001-',
      Name: 'Trade Me Motors',
      Subcategories: [
        {
          Number: '0001-0268-',
          Name: 'Cars',
          Subcategories: [{ Number: '0001-0268-0272-', Name: 'Toyota' }],
        },
      ],
    },
    { Number: '0344-', Name: 'Mobile phones' },
  ],
};

const areas = [
  {
    LocalityId: 2,
    Name: 'Auckland',
    Districts: [
      {
        DistrictId: 155,
        Name: 'East Tamaki',
        Suburbs: [{ SuburbId: 901, Name: 'Flat Bush' }],
      },
    ],
  },
  {
    LocalityId: 15,
    Name: 'Wellington',
    Districts: [
      {
        DistrictId: 200,
        Name: 'Wellington City',
        Suburbs: [{ SuburbId: 902, Name: 'Te Aro' }],
      },
    ],
  },
];

const client = {
  async get(path) {
    if (path === '/v1/tmareas.json') return areas;
    return tree;
  },
};

test.beforeEach(() => resetCaches());

test('web-path roots match the "Trade Me" tree roots', async () => {
  assert.equal(await resolveCategoryId(client, ['motors', 'cars', 'toyota']), '0001-0268-0272-');
  assert.equal(await resolveCategoryId(client, ['mobile-phones']), '0344-');
});

test('the deepest matching category wins', async () => {
  assert.equal(await resolveCategoryId(client, ['motors', 'cars']), '0001-0268-');
});

test('resolves regions, districts and suburbs by name or numeric ID', async () => {
  assert.equal(await resolveRegion(client, 'Auckland'), 2);
  assert.equal(await resolveRegion(client, '2'), 2);
  assert.equal(await resolveDistrict(client, 'East Tamaki', 2), 155);
  assert.equal(await resolveDistrict(client, '155', 2), 155);
  assert.equal(await resolveSuburb(client, 'Flat Bush', { regionId: 2, districtId: 155 }), 901);
  assert.equal(await resolveSuburb(client, 'Te Aro'), 902);
  assert.equal(await resolveRegion(client, 'Atlantis'), null);
});

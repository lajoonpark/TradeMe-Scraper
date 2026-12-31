import { ENDPOINTS } from './constants.js';

/**
 * Resolves human-supplied web paths and place names onto the numeric IDs the API
 * wants. Both documents are fetched once per run and cached.
 */

const slug = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    // The web paths use /a/motors, /a/property and /a/jobs, while the tree
    // names those roots "Trade Me Motors" etc.
    .replace(/^trade-me-/, '');

let categoryCache;

async function categoryIndex(client) {
  if (categoryCache) return categoryCache;
  const tree = await client.get(ENDPOINTS.categories);
  const index = [];
  const walk = (node, trail) => {
    const next = node.Name && node.Name !== 'Root' ? [...trail, slug(node.Name)] : trail;
    if (node.Number) index.push({ id: node.Number, slugs: next });
    for (const child of node.Subcategories || []) walk(child, next);
  };
  walk(tree || {}, []);
  categoryCache = index;
  return index;
}

export function resetCaches() {
  categoryCache = undefined;
  areaCache = undefined;
}

/**
 * Match the deepest category whose slug trail is a suffix of the supplied path.
 * Returns the longest match so `/a/marketplace/computers/laptops` prefers
 * Computers > Laptops over the bare Computers node.
 */
export async function resolveCategoryId(client, segments) {
  const wanted = segments.map(slug).filter(Boolean);
  if (!wanted.length) return null;
  const index = await categoryIndex(client);

  let best = null;
  for (const entry of index) {
    if (entry.slugs.length > wanted.length) continue;
    const tail = wanted.slice(wanted.length - entry.slugs.length);
    if (tail.every((part, i) => part === entry.slugs[i])) {
      if (!best || entry.slugs.length > best.slugs.length) best = entry;
    }
  }
  return best?.id ?? null;
}

let areaCache;

async function areas(client) {
  if (areaCache) return areaCache;
  areaCache = (await client.get(ENDPOINTS.areas)) || [];
  return areaCache;
}

function parseNumericId(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

export async function resolveRegion(client, value) {
  const numeric = parseNumericId(value);
  if (numeric !== null) return numeric;
  if (value === undefined || value === null || !String(value).trim()) return null;

  const needle = slug(String(value));
  const list = await areas(client);
  for (const locality of list) {
    if (slug(locality.Name) === needle) return locality.LocalityId;
  }
  for (const locality of list) {
    for (const district of locality.Districts || []) {
      if (slug(district.Name) === needle) return district.DistrictId;
    }
  }
  return null;
}

export async function resolveDistrict(client, value, regionId = null) {
  const numeric = parseNumericId(value);
  if (numeric !== null) return numeric;
  if (value === undefined || value === null || !String(value).trim()) return null;

  const needle = slug(String(value));
  const list = await areas(client);
  const scoped = regionId != null ? list.filter((loc) => loc.LocalityId === Number(regionId)) : [];
  for (const pool of [scoped, list]) {
    for (const locality of pool) {
      for (const district of locality.Districts || []) {
        if (slug(district.Name) === needle) return district.DistrictId;
      }
    }
  }
  return null;
}

export async function resolveSuburb(client, value, { regionId = null, districtId = null } = {}) {
  const numeric = parseNumericId(value);
  if (numeric !== null) return numeric;
  if (value === undefined || value === null || !String(value).trim()) return null;

  const needle = slug(String(value));
  const list = await areas(client);
  const findIn = (localities, onlyDistrictId) => {
    for (const locality of localities) {
      for (const district of locality.Districts || []) {
        if (onlyDistrictId != null && district.DistrictId !== Number(onlyDistrictId)) continue;
        for (const suburb of district.Suburbs || []) {
          if (slug(suburb.Name) === needle) return suburb.SuburbId;
        }
      }
    }
    return null;
  };

  const scopedLocalities = regionId != null ? list.filter((loc) => loc.LocalityId === Number(regionId)) : list;
  return (
    (districtId != null ? findIn(scopedLocalities, districtId) : null) ??
    (regionId != null ? findIn(scopedLocalities, null) : null) ??
    findIn(list, null)
  );
}

'use strict';

// Canonical country metadata (ISO 3166-1 alpha-2) with common aliases used across public VPN feeds
const COUNTRIES = {
  US: { name: 'United States', aliases: ['usa', 'united_states', 'united states of america', 'america'] },
  GB: { name: 'United Kingdom', aliases: ['uk', 'united_kingdom', 'great britain', 'england'] },
  DE: { name: 'Germany', aliases: ['deutschland'] },
  UA: { name: 'Ukraine', aliases: ['ukraina'] },
  RU: { name: 'Russia', aliases: ['russian federation', 'russian_federation'] },
  CN: { name: 'China', aliases: ['prc', "people's republic of china"] },
  HK: { name: 'Hong Kong', aliases: ['hong_kong'] },
  JP: { name: 'Japan', aliases: [] },
  SG: { name: 'Singapore', aliases: [] },
  CA: { name: 'Canada', aliases: [] },
  NL: { name: 'Netherlands', aliases: ['holland'] },
  FR: { name: 'France', aliases: [] },
  IN: { name: 'India', aliases: [] },
  AU: { name: 'Australia', aliases: [] },
  CH: { name: 'Switzerland', aliases: [] },
  SE: { name: 'Sweden', aliases: [] },
  NO: { name: 'Norway', aliases: [] },
  FI: { name: 'Finland', aliases: [] },
  DK: { name: 'Denmark', aliases: [] },
  PL: { name: 'Poland', aliases: [] },
  IT: { name: 'Italy', aliases: [] },
  ES: { name: 'Spain', aliases: [] },
  PT: { name: 'Portugal', aliases: [] },
  BR: { name: 'Brazil', aliases: [] },
  AR: { name: 'Argentina', aliases: [] },
  MX: { name: 'Mexico', aliases: [] },
  KR: { name: 'South Korea', aliases: ['korea republic of', 'korea, republic of', 'republic of korea', 'korea'] },
  TW: { name: 'Taiwan', aliases: [] },
  VN: { name: 'Vietnam', aliases: ['viet nam', 'viet_nam'] },
  TH: { name: 'Thailand', aliases: [] },
  ID: { name: 'Indonesia', aliases: [] },
  MY: { name: 'Malaysia', aliases: [] },
  PH: { name: 'Philippines', aliases: [] },
  TR: { name: 'Turkey', aliases: ['turkiye'] },
  AE: { name: 'United Arab Emirates', aliases: ['uae', 'united_arab_emirates'] },
  SA: { name: 'Saudi Arabia', aliases: ['saudi_arabia'] },
  IL: { name: 'Israel', aliases: [] },
  ZA: { name: 'South Africa', aliases: ['south_africa'] },
  EG: { name: 'Egypt', aliases: [] },
  NG: { name: 'Nigeria', aliases: [] },
  RO: { name: 'Romania', aliases: [] },
  BG: { name: 'Bulgaria', aliases: [] },
  CZ: { name: 'Czechia', aliases: ['czech republic', 'czech_republic'] },
  AT: { name: 'Austria', aliases: [] },
  BE: { name: 'Belgium', aliases: [] },
  IE: { name: 'Ireland', aliases: [] },
  GR: { name: 'Greece', aliases: [] },
  HU: { name: 'Hungary', aliases: [] },
  RO2: null,
  RS: { name: 'Serbia', aliases: [] },
  HR: { name: 'Croatia', aliases: [] },
  EE: { name: 'Estonia', aliases: [] },
  LV: { name: 'Latvia', aliases: [] },
  LT: { name: 'Lithuania', aliases: [] },
  MD: { name: 'Moldova', aliases: ['republic of moldova'] },
  KZ: { name: 'Kazakhstan', aliases: [] },
  BY: { name: 'Belarus', aliases: [] },
  GE: { name: 'Georgia', aliases: [] },
  AM: { name: 'Armenia', aliases: [] },
  AZ: { name: 'Azerbaijan', aliases: [] },
  AL: { name: 'Albania', aliases: [] },
  BA: { name: 'Bosnia and Herzegovina', aliases: ['bosnia_and_herzegovina'] },
  MK: { name: 'North Macedonia', aliases: ['north_macedonia'] },
  CY: { name: 'Cyprus', aliases: [] },
  LU: { name: 'Luxembourg', aliases: [] },
  IS: { name: 'Iceland', aliases: [] },
  MT: { name: 'Malta', aliases: [] },
  LI: { name: 'Liechtenstein', aliases: [] },
  NZ: { name: 'New Zealand', aliases: ['new_zealand'] },
  CL: { name: 'Chile', aliases: [] },
  CO: { name: 'Colombia', aliases: [] },
  PE: { name: 'Peru', aliases: [] },
  PA: { name: 'Panama', aliases: [] },
  CR: { name: 'Costa Rica', aliases: ['costa_rica'] },
  DZ: { name: 'Algeria', aliases: [] },
  MA: { name: 'Morocco', aliases: [] },
  TN: { name: 'Tunisia', aliases: [] },
  KE: { name: 'Kenya', aliases: [] },
  MU: { name: 'Mauritius', aliases: [] },
  PK: { name: 'Pakistan', aliases: [] },
  BD: { name: 'Bangladesh', aliases: [] },
  MM: { name: 'Myanmar', aliases: [] },
  KH: { name: 'Cambodia', aliases: [] },
  LA: { name: 'Laos', aliases: [] },
  UZ: { name: 'Uzbekistan', aliases: [] },
  IQ: { name: 'Iraq', aliases: [] },
  IR: { name: 'Iran', aliases: [] },
  LY: { name: 'Libya', aliases: [] },
  MO: { name: 'Macao', aliases: [] },
  BZ: { name: 'Belize', aliases: [] },
  NE: { name: 'Niger', aliases: [] },
  SK: { name: 'Slovakia', aliases: [] },
  SI: { name: 'Slovenia', aliases: [] },
  CU: { name: 'Custom / Imported', aliases: ['custom'] },
};

delete COUNTRIES.RO2;

// Countries pinned in "Top Locations" matching user request + major regions
const TOP_COUNTRY_CODES = ['US', 'GB', 'DE', 'UA', 'RU', 'CN', 'HK', 'JP', 'SG', 'CA', 'FR', 'NL', 'IN'];

const ALIAS_TO_CODE = new Map();
for (const [code, info] of Object.entries(COUNTRIES)) {
  ALIAS_TO_CODE.set(code.toLowerCase(), code);
  ALIAS_TO_CODE.set(info.name.toLowerCase(), code);
  ALIAS_TO_CODE.set(info.name.toLowerCase().replace(/\s+/g, '_'), code);
  for (const alias of info.aliases) {
    ALIAS_TO_CODE.set(alias.toLowerCase(), code);
  }
}

function normalizeCountryCode(input) {
  if (!input || typeof input !== 'string') return null;
  const cleaned = input
    .trim()
    .replace(/\.txt$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();

  if (ALIAS_TO_CODE.has(cleaned)) return ALIAS_TO_CODE.get(cleaned);
  const underscore = cleaned.replace(/\s+/g, '_');
  if (ALIAS_TO_CODE.has(underscore)) return ALIAS_TO_CODE.get(underscore);

  // Two-letter ISO fallback
  if (/^[a-z]{2}$/.test(cleaned)) {
    const upper = cleaned.toUpperCase();
    if (COUNTRIES[upper]) return upper;
  }
  return null;
}

function getCountryName(code) {
  const upper = (code || '').toUpperCase();
  return COUNTRIES[upper] ? COUNTRIES[upper].name : upper || 'Unknown';
}

module.exports = {
  COUNTRIES,
  TOP_COUNTRY_CODES,
  normalizeCountryCode,
  getCountryName,
};

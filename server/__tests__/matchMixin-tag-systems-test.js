'use strict';
/**
 * Tests that `addPatient` writes match issue tags under the same system `lib/routes/match.js` reads them from when
 * `systems:CRBaseURI` is not the default. The systems are fixed when the modules load, so the base URI is set first.
 */
const mockClone = (value) => JSON.parse(JSON.stringify(value));
const mockState = { store: {}, saved: [], match: null };

jest.mock('../lib/fhir', () => () => ({
  getResource: ({ query }, callback) => {
    const entry = [];
    if (query.startsWith('identifier=')) {
      const value = query.split('|')[1].split('&')[0];
      for (const patient of Object.values(mockState.store)) {
        if ((patient.identifier || []).find((identifier) => identifier.value === value)) {
          entry.push({ resource: mockClone(patient), search: { mode: 'match' } });
        }
      }
    }
    return callback({ entry }, 200);
  },
  saveResource: ({ resourceData }, callback) => {
    mockState.saved.push(mockClone(resourceData));
    callback(null, {
      entry: resourceData.entry.map((entry) => ({ response: { status: '200 OK', location: `${entry.request.url}/_history/1`, etag: '1' } })),
    });
  },
  '$meta-delete': () => Promise.resolve(),
  createGoldenRecord: () => ({ id: 'NEWGOLDEN', resourceType: 'Patient', meta: { tag: [] } }),
}));
jest.mock('../lib/esMatching', () => ({
  performMatch: (args, callback) => callback(mockState.match()),
}));
jest.mock('../lib/tools/cacheFHIR', () => ({
  fhir2ES: (args, callback) => callback(null),
}));

const CUSTOM_CR_BASE_URI = 'http://cr.example.org/fhir';
const config = require('../lib/config');
const DEFAULT_CR_BASE_URI = config.get('systems:CRBaseURI');
config.set('systems:CRBaseURI', CUSTOM_CR_BASE_URI);
const matchMixin = require('../lib/mixins/matchMixin');
afterAll(() => config.set('systems:CRBaseURI', DEFAULT_CR_BASE_URI));

test('potentialMatches is written under the configured CRBaseURI', async () => {
  mockState.match = () => ({
    error: false,
    FHIRAutoMatched: { entry: [] },
    FHIRPotentialMatches: { entry: [{ resource: { resourceType: 'Patient', id: 'P', link: [{ other: { reference: 'Patient/G1' } }] } }] },
    FHIRConflictsMatches: { entry: [] },
    ESMatches: [],
    matchedGoldenRecords: { entry: [] },
  });
  const resource = {
    resourceType: 'Patient',
    id: 'A',
    identifier: [{ system: 'http://clientregistry.org/openmrs', value: 'A' }],
  };
  await new Promise((resolve) => matchMixin.addPatient('openmrs', { entry: [{ resource }] }, resolve));

  const saved = mockState.saved.flatMap((bundle) => bundle.entry).filter((entry) => entry.resource.id === 'A');
  const tags = saved[saved.length - 1].resource.meta.tag;
  expect(tags).toContainEqual(expect.objectContaining({ system: `${CUSTOM_CR_BASE_URI}/matchIssues`, code: 'potentialMatches' }));
});

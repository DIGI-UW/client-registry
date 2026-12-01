const path = require('path');
const Sequencer = require('@jest/test-sequencer').default;

/**
 * Runs the e2e feature files in a fixed order, because they share one OpenCR instance: resolving match issues
 * expects the patients that the add-patient features create. Files not listed here run afterwards, by name.
 */
const ORDER = [
  'add-single-patient.steps.js',
  'add-multiple-patient.steps.js',
  'get-patient.steps.js',
  'get-patient-potential-matches.steps.js',
  'resolve-match-Issues-steps.js',
  'break-match.steps.js',
  'unbreak-match.steps.js',
];

class E2ESequencer extends Sequencer {
  sort(tests) {
    const rank = (test) => {
      const i = ORDER.indexOf(path.basename(test.path));
      return i === -1 ? ORDER.length : i;
    };
    return [...tests].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  }
}

module.exports = E2ESequencer;

'use strict';
/** Tests that `updateConfigFile` keeps working when the config file can't be written, as on a read-only mount. */
const fs = require('fs');
const config = require('../lib/config');
const { updateConfigFile } = require('../lib/mixins/generalMixin');

afterEach(() => jest.restoreAllMocks());

test('a config file that cannot be written still updates the in-memory config and calls back', async () => {
  const writeFile = jest.spyOn(fs, 'writeFile').mockImplementation((file, data, callback) => {
    callback(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }));
  });

  await new Promise((resolve) => updateConfigFile(['sync', 'lastFHIR2ESSync'], '2021-03-04T05:06:07', resolve));

  expect(writeFile).toHaveBeenCalledTimes(1);
  expect(config.get('sync:lastFHIR2ESSync')).toBe('2021-03-04T05:06:07');
});

const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('unBreakMatch.feature');
const baseURL = 'https://localhost:3000/match';
const options = clientOptions();
let response;

defineFeature( feature, test => {
  test("UnBreaking a match", ({ given, when, then }) => {
    let patientIDs;
    given("Patient IDs", ids => {
      patientIDs = JSON.parse(ids);
    } );
    when("The POS sends Patient IDS", async() => {
      let url = URI(baseURL).segment('unbreak-match').toString();
      options.method = 'POST';
      options.url = url;
      options.data = patientIDs;
      response = await axios(options);
    } );
    then("The server responds with status code 201", () => {
      expect(response.status).toEqual(201);
    } );
  } );
} );


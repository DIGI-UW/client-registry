const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('resolveMatchIssues.feature');
const baseURL = 'https://localhost:3000/match';
const options = clientOptions();
let response;

defineFeature( feature, test => {
  test("Resolving match issue", ({ given, when, then }) => {
    let reqData;
    given("Resolve details", details => {
      reqData = JSON.parse(details);
    } );
    when("The POS sends resolve details", async() => {
      let url = URI(baseURL).segment('resolve-match-issue').toString();
      options.method = 'POST';
      options.url = url;
      options.data = reqData;
      response = await axios(options);
    } );
    then("The server responds with status code 200", () => {
      expect(response.status).toEqual(200);
    } );
  } );
} );


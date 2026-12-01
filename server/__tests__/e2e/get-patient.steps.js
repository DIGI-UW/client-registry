const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('getPatient.feature');
const baseURL = 'https://localhost:3000/fhir';
const options = clientOptions();

defineFeature( feature, test => {
  test("Get an existing patient", ({ given, when, then }) => {
    let patientID;
    let response;
    given("Patient d55e15fd-d7a6-42b8-89cc-560e3578ef7f exists on the server", id => {
      patientID = id;
    } );
    when("A system requests patient d55e15fd-d7a6-42b8-89cc-560e3578ef7f", async() => {
      let url = URI(baseURL).segment('Patient').segment('d55e15fd-d7a6-42b8-89cc-560e3578ef7f').toString();
      options.method = 'GET';
      options.url = url;
      let resp = await axios(options);
      response = resp;
    } );
    then("Patient d55e15fd-d7a6-42b8-89cc-560e3578ef7f is returned", () => {
      expect(response.data.id).toEqual(patientID);
    } );
  } );
} );

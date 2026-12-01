const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('addMultiplePatients.feature');
const baseURL = 'https://localhost:3000/fhir';
const options = clientOptions();
let response;

defineFeature( feature, test => {
  test("Add new multiple Patients", ({ given, when, then }) => {
    let patient;
    given("New multiple Patients", newPatient => {
      patient = JSON.parse(newPatient);
    } );
    when("The POS sends multiple Patients", async() => {
      let url = URI(baseURL).toString();
      options.method = 'POST';
      options.url = url;
      options.data = patient;
      response = await axios(options);
    } );
    then("The added Patient Location and CRID are returned", () => {
      // the second patient carries patient2's OpenMRS identifier, so it updates the existing d55e15fd
      expect(JSON.parse(response.headers.location)).toEqual([
        "Patient/3fe45cb4-1a1b-4e3b-a064-0a83df6164f2",
        "Patient/d55e15fd-d7a6-42b8-89cc-560e3578ef7f",
      ]);
      expect(JSON.parse(response.headers.locationcruid)).toEqual([
        "Patient/9dd75a6a-2408-43d0-a577-d38292f4a73f",
        "Patient/9dd75a6a-2408-43d0-a577-d38292f4a73f",
      ]);
    } );
  } );
} );


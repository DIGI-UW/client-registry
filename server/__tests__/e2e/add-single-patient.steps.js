const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('addSinglePatient.feature');
const baseURL = 'https://localhost:3000/fhir';
const options = clientOptions();
let response;

defineFeature( feature, test => {
  test("Add a new single Patient", ({ given, when, then }) => {
    let patient;
    given("A new single Patient", newPatient => {
      patient = JSON.parse(newPatient);
    } );
    when("The POS sends the Patient", async() => {
      let url = URI(baseURL).segment('Patient').toString();
      options.method = 'POST';
      options.url = url;
      options.data = patient;
      response = await axios(options);
    } );
    then("The added Patient Location and CRID are returned", () => {
      expect(response.headers.location).toEqual("Patient/6f017270-a089-4b23-a667-3f8508412ca0");
      // matches patient2 (d55e15fd), so it joins that patient's golden record
      expect(response.headers.locationcruid).toEqual("Patient/9dd75a6a-2408-43d0-a577-d38292f4a73f");
    } );
  } );
} );


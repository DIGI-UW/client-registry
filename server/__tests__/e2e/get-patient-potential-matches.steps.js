const URI = require('urijs');
jest.unmock('axios');
const axios = require('axios');
const { defineFeature } = require('jest-cucumber');
const { clientOptions, feature: loadFeature } = require('./support/client');

const feature = loadFeature('getPatientPotentialMatches.feature');
const baseURL = 'https://localhost:3000/match';
const options = clientOptions();
let response;
let potentialMatches = [{
  "id": "04cdafc2-cc7b-435e-bd5b-0ee12a2367b7",
  "identifier_http://clientregistry.org/openmrs": "patient10",
  "identifier_http://health.go.ug/cr/nationalid": "228374810",
  "identifier_http://system1.org": "12310",
  "gender": "male",
  "given": "Mahengenya",
  "family": "Masunga",
  "birthDate": "1980-01-08",
  "phone": "0678 111177",
  "uid": "74bf4455-20e3-4acc-9fe1-888898ceb815",
  "ouid": "74bf4455-20e3-4acc-9fe1-888898ceb815",
  "source_id": "patient10",
  "source": "OpenMRS",
  "sources": ["openmrs"],
  "scores": {
    "patient11": 2
  },
  "matchTypes": {
    "patient11": "potential"
  },
  "flagReasons": []
}, {
  "id": "c5c94f59-3c8c-4636-b747-235fbe55f80a",
  "identifier_http://clientregistry.org/openmrs": "patient11",
  "identifier_http://health.go.ug/cr/nationalid": "228374810",
  "identifier_http://system1.org": "12310",
  "gender": "male",
  "given": "Mahengenya",
  "family": "Masunga",
  "birthDate": "1980-01-08",
  "phone": "0678 11177",
  "uid": "0db56938-46b5-4d8f-83e5-d3d4b96248db",
  "ouid": "0db56938-46b5-4d8f-83e5-d3d4b96248db",
  "source_id": "patient11",
  "source": "OpenMRS",
  "sources": ["openmrs"],
  "scores": {
    "patient10": 2
  },
  "matchTypes": {
    "patient10": "potential"
  },
  "flagReasons": []
}];

defineFeature( feature, test => {
  test("Get patient match", ({ given, when, then }) => {
    let patientID;
    given("Patient ID", id => {
      patientID = id;
    } );
    when("The POS sends patient ID", async() => {
      let url = URI(baseURL).segment('potential-matches').segment(patientID).toString();
      options.method = 'GET';
      options.url = url;
      response = await axios(options);
    } );
    then("Potential matches are returned", () => {
      expect(response.data).toEqual(potentialMatches);
    } );
  } );
} );


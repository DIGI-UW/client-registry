# Configuration

Often there are many records of the same person but in many people in different systems. The purpose of the Client Registry is to link patients in different systems, but not to transfer any data, neither clinical records nor demographic data.

!!! caution
    The Client Registry does not store clinical information. Having the Client Registry enables the ability to create a Shared Health Record in the future.

!!! note
    OpenSearch and ElasticSearch uses exactly the same technology and have almost the same configuration, i.e ports etc. The configuration file of OpenCR uses parameter elasticsearch to refer to either ElasticSearch or OpenSearch.

The Client Registry stores the patient demographic data submitted to it in queries. The Client Registry stores demographic data at least in the HAPI FHIR Server, which can have any database backend an implementer chooses to use.

OpenSearch/ElasticSearch (ES) is a required search engine for matching, and may requires configuration.

JSON files are used to configure the system. Later iterations will support environment variables and a graphical interface. See <https://github.com/openhie/client-registry/tree/master/server/config> for example configuration files discussed here.

## Deciding Between a Standalone or Mediator Configuration

A central application is the Client Registry Service, as distinct from the larger Client Registry platform. There are two options for running the application, as an OpenHIM mediator or as standalone application.

Choose running the app standalone when:

- For testing, demonstration, or development environments.
- There are few clients that will connect to managing client authentication and roles will not be a burden.
- There is no need for an additional layer of auditing.

Choose running the app as a mediator when:

- For production. The central application should be run as a mediator registered in OpenHIM.
- There are many clients that will need to connect.
- There is a need to audit transactions.
- There is an existing health information exchange layer or OpenHIM.
- One advantage of using the OpenHIM interface is the ability to change settings like the FHIR server.

## Security and Privacy

Many configuration options relate to privacy and security. These steps are critical to address. See the [security page](security.md)

Whether in standalone or as a mediator, the Client Registry must interact only with known, trusted clients with TLS certificates. Clients must be registered and certificates assigned to them.

In standalone mode, the server runs TLS by default, and requires signed certificates. Client certificate needs can be turned off in OpenHIM when running as a mediator and this feature must be regularly audited to ensure security.

## Connecting Services

The default ports are as follows:

- **3000**: Client Registry Service
- **9200**: OpenSearch/ElasticSearch (closed to external)
- **8080**: HAPI FHIR Server (closed to external)

In `server/config/config_development_template.json` there is a template for configuration.

[Link to file](https://github.com/openhie/client-registry/blob/master/server/config/config_development_template.json)

Contents of `server/config/config_development_template.json`

```json
{
  "app": {
    "port": 3000,
    "installed": false
  },
  "mediator": {
    "api": {
      "username": "root@openhim.org",
      "password": "openhim-password",
      "apiURL": "https://localhost:8080",
      "trustSelfSigned": true,
      "urn": ""
    },
    "register": false
  },
  "fhirServer": {
    "baseURL": "http://localhost:8080/clientregistry/fhir",
    "username": "hapi",
    "password": "hapi"
  },
  "elastic": {
    "server": "http://localhost:9200",
    "username": "",
    "password": "",
    "max_compilations_rate": "10000/1m",
    "index": "patients"
  },
  "structureDefinition": {
    "reportRelationship": "patientreport"
  },
  "matching": {
    "tool": "mediator"
  },
  "systems": {
    "openmrs": {
      "uri": "http://clientregistry.org/openmrs"
    },
    "dhis2": {
      "uri": "http://clientregistry.org/dhis2"
    },
    "lims": {
      "uri": "http://clientregistry.org/lims"
    },
    "brokenMatch": {
      "uri": "http://ihris.org/CR/brokenMatch"
    }
  },
  "__comments": {
    "matching.tool": "this tells if the app should use mediator algorithms or elasticsearch algorithms for matching, two options mediator and elasticsearch"
  }
}
```

### General App Configuration

`app.port` is the port the application will run on.

`app.installed` set to `true` stops the Client Registry Service from loading its structure definitions, search parameters, report relationships and default data into HAPI FHIR Server at startup. Left `false`, it loads them once and then records that in HAPI as the resource `Basic/opencr-installed`; when any of them fails to load, the service stops without recording it, so the next start loads them all again. Deleting that resource loads them again on the next start, which also resets the default admin user's password. Do this after upgrading to a release that ships new resources, since resources already loaded are not reloaded. After adding fields to the decision rules, delete both that resource and the Elasticsearch index (`patients` by default) before restarting: the first reloads the report relationship with the new fields, and the second makes the next start rebuild the index from HAPI. Deleting only the resource leaves the patients indexed before the change without the new fields, so rules that use them do not match those patients. With `false`, each start reads that resource, and the service stops if HAPI cannot be reached, answers with an error, answers 404 without a FHIR OperationOutcome (for example with a wrong `fhirServer.baseURL`), or answers with success but with something other than that resource (for example a login page in front of HAPI); set `true` to start without loading or checking.

The Client Registry Service does not write to its configuration file on its own, so the file can be mounted read-only. Mount the file rather than its folder: in mediator mode the service writes `tmpConfig.json` into the same folder. The time of the last sync from HAPI to Elasticsearch is kept on the Elasticsearch index, and deleting the index makes the next start rebuild it from HAPI. With Elasticsearch security on, the service needs the `view_index_metadata` privilege on the index to read that time and the `manage` privilege to record it. Without the first it never syncs from HAPI, so only patients submitted through the Client Registry Service are indexed and changes made in HAPI directly are not. Without the second it cannot record the time, so each start syncs again from the last time recorded, or rebuilds the whole index when none was. A `sync.lastFHIR2ESSync` left in an older configuration file is ignored, so the first start after upgrading rebuilds the index once. Only the `POST /ocrux/updateConfig` request writes the file, and it fails with no change when the file is read-only.

### Matching Options

There are a number of settings under "matching" that control the matching
behavior of the registry.

`matching.autoMatchPatientWithHumanAdjudTag` (default `false`) controls whether automatic matching may override a reviewer's decisions. When a reviewer saves a group of records on the resolve page, the records they confirmed belong together are protected: a later resubmission won't move them apart, and a record that now matches elsewhere is flagged for review instead. Setting this to `true` removes that protection, so confirmed records are re-matched like any other.

`matching.propagateGoldenRecordMoves` (default `false`) decides what happens to the records a resubmitted record leaves behind. It only works with OpenSearch/Elasticsearch matching (`matching.tool: "elasticsearch"`), not with the mediator.

For example, Ed Jones from Hospital A and Ed Jones from Hospital B share golden record 1, and Taylor Smith from Hospital C is on golden record 2. Hospital B updates its Ed Jones record, which now matches Taylor Smith more strongly, so it moves to golden record 2. With this setting off, Hospital A's Ed Jones stays on golden record 1 and nothing records that anything happened. With it on:

- Hospital A's record follows only if it automatically matches the records moving to golden record 2 (Hospital B's Ed Jones, Taylor Smith, or another record that's following) more strongly than any record staying behind. A potential match isn't enough.
- The decision rule that matched Hospital B's record to golden record 2 decides, with its `onGoldenRecordMove` property, whether followers are moved (`merge`) or flagged for review (`flag`, the default). See [Decision Rules](decision_rules.md).
- Records confirmed by a reviewer never move this way; the records left with them are flagged instead. A record with a broken match against the records it would join stays behind and is flagged.

`matching.goldenRecordMoveTieBreak` decides what a record does when it matches a record that's moving and a record that's staying equally strongly: `stay` (the default), `follow`, or `flag`, which keeps it in place and flags it for review.

Every flag these settings raise records its reason, which reviewers see on the Action Required tab. See [Human Adjudication](../user/ui-advanced.md).

### Mediator App Configuration

`mediator.register` to true if the application will run as a mediator. Or, to false if the app will run as standalone.

`mediator.api.xx` settings are only if running as a mediator.

`mediator.api.username | password` must be different. The existing settings are defaults and must be changed when configuring the OpenHIM.

`mediator.api.trustSelfSigned` should be set to false in production or any sensitive environment. True is only for demonstrations.

### FHIR Server

The currently supported FHIR version is R4.

`fhirServer.baseURL` is the default. Note that it may change depending on the way HAPI is installed. It may, for example, default to a baseURL of <http://localhost:8080/baseR4/>.

`fhirServer.username | password` must be changed from defaults in HAPI.

### Configure with Environment variables

In the scenario where only a few fields require changing it could be useful to configure these fields with Environment variables.
Any value within the openCR config file object can be manually configured via enviroment variable.

> OpenHIM Mediator config cannot be configured in this manner

OpenCR uses the `nconf` library to store app config. nconf stores the config files in memory and environemnt variables take precedence.
See the config object below:

```json
{
  "app": {
    "port": 3000
  }
  ,
  ...
}
```

To configure the port field tfrom 300 to 3003 the syntax would be: `app:port=3003`.
However, the colon syntax does not work well in many instances. To handle this we have configured nconf to accept **__** as a replacement for the colon separator. What this means is that to configure the port field you would use the following, `app__port=3003`.
This syntax works for deeper nested config as well. For example, let's configure **password** in the config object below:

```json

{
  ...
  "mediator": {
    "api": {
      "password": "openhim-password"
    }
  }
}
```

The syntax to change the field from **openhim-password** to **newPassword** would be `mediator__api__password=newPassword`

### OpenSearch/ElasticSearch Configuration

For OpenSearch/ElasticSearch, the relationship between patient resources in FHIR and what fields are synchronized in OpenSearch/ElasticSearch must be explicitly defined. This is termed the Report Relationship mapping. One must define what resource to be used (patient) and what fields need to be available in OpenSearch/ElasticSearch. After this, the Client Registry reads these fields, and populates OpenSearch/ElasticSearch with the information.

In `resources/Relationships/PatientRelationship.json` there is a template for configuration.

[Link to file](https://github.com/DIGI-UW/client-registry/blob/main/resources/Relationships/PatientRelationship.json)

Contents of `resources/Relationships/PatientRelationship.json`

```json
{
  "resourceType": "Basic",
  "id": "patientreport",
  "meta": {
    "versionId": "1",
    "lastUpdated": "2019-07-30T07:34:24.098+00:00",
    "profile": ["http://ihris.org/fhir/StructureDefinition/iHRISRelationship"]
  },
  "extension": [
    {
      "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportDetails",
      "extension": [
        {
          "url": "label",
          "valueString": "Patient Report"
        },
        {
          "url": "name",
          "valueString": "patients"
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "gender"
            },
            {
              "url": "name",
              "valueString": "gender"
            }
          ]
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "birthDate"
            },
            {
              "url": "name",
              "valueString": "birthDate"
            }
          ]
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "given"
            },
            {
              "url": "name",
              "valueString": "name.where(use='official').last().given"
            }
          ]
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "family"
            },
            {
              "url": "name",
              "valueString": "name.where(use='official').last().family"
            }
          ]
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "fullname"
            },
            {
              "url": "name",
              "valueString": "name.where(use='official').last().text"
            }
          ]
        },
        {
          "url": "http://ihris.org/fhir/StructureDefinition/iHRISReportElement",
          "extension": [
            {
              "url": "label",
              "valueString": "phone"
            },
            {
              "url": "name",
              "valueString": "telecom.where(system='phone').value"
            }
          ]
        }
      ]
    }
  ],
  "code": {
    "coding": [
      {
        "system": "http://ihris.org/fhir/ValueSet/ihris-resource",
        "code": "iHRISRelationship"
      }
    ],
    "text": "iHRISRelationship"
  },
  "subject": {
    "reference": "StructureDefinition/Patient"
  }
}
```

### OpenHIM Mediator JSON Configuration

If using OpenHIM, it must be configured for proper clients and roles to accept and forward requests from the Client Registry. An example export of a working JSON configuration that can be imported for development purposes is available.

[Link to file](https://github.com/openhie/client-registry/blob/master/server/config/mediator.json)

Contents of `server/config/mediator.json`

```json
{
  "urn": "urn:uuid:4bc42b2f-b5a8-473d-8207-5dd5c61f0c4a",
  "version": "0.0.1",
  "name": "Client Registry",
  "description": "Uganda Client Registry",
  "config": {
    "fhirServer": {
      "username": "hapi",
      "password": "hapi",
      "baseURL": "http://localhost:8080/hapi/fhir"
    },
    "elastic": {
      "server": "http://localhost:9200",
      "username": "",
      "password": "",
      "max_compilations_rate": "10000/1m",
      "index": "patients"
    },
    "matching": {
      "tool": "elasticsearch"
    }
  },
  "configDefs": [
    {
      "param": "fhirServer",
      "displayName": "FHIR Server",
      "description": "FHIR Server Configuration Details",
      "type": "struct",
      "template": [
        {
          "type": "string",
          "description": "The base URL (e.g. http://localhost:8080/hapi/fhir)",
          "displayName": "Base URL",
          "param": "baseURL"
        },
        {
          "type": "string",
          "description": "Username required to access FHIR server",
          "displayName": "Username",
          "param": "username"
        },
        {
          "type": "password",
          "description": "Password required to access FHIR server",
          "displayName": "Password",
          "param": "password"
        }
      ],
      "values": []
    },
    {
      "param": "elastic",
      "displayName": "Elasticsearch Server",
      "description": "Elasticsearch Server Configuration Details",
      "type": "struct",
      "template": [
        {
          "type": "string",
          "description": "The base URL (e.g. http://localhost:9200)",
          "displayName": "Base URL",
          "param": "server"
        },
        {
          "type": "string",
          "description": "Username required to access elasticsearch server",
          "displayName": "Username",
          "param": "username"
        },
        {
          "type": "password",
          "description": "Password required to access elasticsearch server",
          "displayName": "Password",
          "param": "password"
        },
        {
          "type": "string",
          "description": "Number of requests to compile per minute",
          "displayName": "Maximum Compilations Rate",
          "param": "max_compilations_rate"
        },
        {
          "type": "string",
          "description": "index to use for data storage",
          "displayName": "Index Name",
          "param": "index"
        }
      ],
      "values": []
    },
    {
      "param": "matching",
      "displayName": "FHIR Server",
      "description": "FHIR Server Configuration Details",
      "type": "struct",
      "template": [
        {
          "type": "option",
          "values": ["mediator", "elasticsearch"],
          "description": "Tool to Use for Matching",
          "displayName": "Tool to Use for Matching",
          "param": "tool"
        }
      ],
      "values": []
    }
  ],
  "defaultChannelConfig": [
    {
      "requestBody": true,
      "responseBody": true,
      "name": "Add Patients",
      "description": "Post a new patient into the client registry",
      "urlPattern": "/addPatient",
      "matchContentRegex": null,
      "matchContentXpath": null,
      "matchContentValue": null,
      "matchContentJson": null,
      "pollingSchedule": null,
      "tcpHost": null,
      "tcpPort": null,
      "autoRetryPeriodMinutes": 60,
      "autoRetryEnabled": false,
      "rewriteUrlsConfig": [],
      "addAutoRewriteRules": true,
      "rewriteUrls": false,
      "status": "enabled",
      "alerts": [],
      "txRerunAcl": [],
      "txViewFullAcl": [],
      "txViewAcl": [],
      "properties": [],
      "matchContentTypes": [],
      "routes": [
        {
          "name": "Add Patient",
          "secured": false,
          "host": "localhost",
          "port": 3000,
          "path": "/addPatient",
          "pathTransform": "",
          "primary": true,
          "username": "",
          "password": "",
          "forwardAuthHeader": false,
          "status": "enabled",
          "type": "http"
        }
      ],
      "authType": "public",
      "whitelist": [],
      "allow": [],
      "type": "http",
      "methods": ["POST"]
    }
  ],
  "endpoints": [
    {
      "name": "Activate Client Registry",
      "host": "localhost",
      "path": "/addPatient",
      "port": 3000,
      "primary": true,
      "forwardAuthHeader": false,
      "status": "enabled",
      "type": "http"
    }
  ],
  "_uptime": 2201.945,
  "_lastHeartbeat": "2017-12-15T03:47:03.365Z",
  "_configModifiedTS": "2017-12-15T02:52:49.054Z"
}
```

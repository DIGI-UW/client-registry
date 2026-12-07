import axios from "axios";
export const generalMixin = {
  methods: {
    countMatchIssues() {
      axios.get(`/ocrux/match/count-match-issues`).then((response) => {
        if(response.data) {
          this.$store.state.totalMatchIssues = response.data.total
        }
      })
    },
    countNewAutoMatches() {
      axios.get(`/ocrux/match/count-new-auto-matches`).then((response) => {
        if(response.data) {
          this.$store.state.totalAutoMatches = response.data.total
        }
      })
    },
    /** @returns The short label for a flag reason code (see the server's FLAG_REASONS), or the code if it has none */
    flagReasonLabel(code) {
      const key = `flag_reason_${code}`;
      return this.$te(key) ? this.$t(key) : code;
    },
    // Comma-separated display names of the systems that submitted a record, given the record (read from its clientid
    // tags), its list of client ids, or one client id.
    getSubmittingSystems(source) {
      let codes = [];
      if (Array.isArray(source)) {
        codes = source;
      } else if (source && typeof source === "object") {
        codes = ((source.meta && source.meta.tag) || [])
          .filter((tag) => tag.system === "http://openclientregistry.org/fhir/clientid")
          .map((tag) => tag.code);
      } else if (source) {
        codes = [source];
      }
      let names = [];
      for (let code of codes) {
        let name = this.getClientDisplayName(code) || code;
        if (name && names.indexOf(name) === -1) names.push(name);
      }
      return names.join(", ");
    },
    getClientDisplayName(clientid) {
      let clientDet = this.$store.state.clients.find((client) => {
        return client.id === clientid
      })
      if (clientDet) {
        return clientDet.displayName
      }
      return
    },
    getClients() {
      axios
        .get("/ocrux/config/getClients")
        .then(response => {
          this.$store.state.clients = response.data;
        })
        .catch(err => {
          throw err;
        });
    },
    getSystemURIDisplayName(systemURI) {
      if(systemURI === 'http://openclientregistry.org/fhir/sourceid') {
        return {
          name: 'Internal ID',
          id: 'internalid'
        }
      }
      let name, id
      for (let index in this.$store.state.systemURI) {
        let systemURIDet
        if (Array.isArray(this.$store.state.systemURI[index].uri)) {
          systemURIDet = this.$store.state.systemURI[index].uri.find((uri) => {
            return uri === systemURI
          })
        } else {
          if (this.$store.state.systemURI[index].uri === systemURI) {
            systemURIDet = systemURI
          }
        }
        if (systemURIDet) {
          name = this.$store.state.systemURI[index].displayName
          id = index
          break;
        }
      }
      return {
        name,
        id
      }
    }
  }
}
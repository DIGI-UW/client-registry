import Vue from "vue";
import Vuetify from "vuetify/lib/framework";
import * as components from "vuetify/lib/components";
import * as directives from "vuetify/lib/directives";

// Registers every component globally because there is no Vite equivalent of vuetify-loader's
// per-template imports for Vuetify 2.
Vue.use(Vuetify, { components, directives });

export default new Vuetify({
    theme: {
    options: {
      customProperties: true
    },
    themes: {
      light: {
        primary: {
          base: "#569fd3",
          darken1: "0d3552",
          darken2: "011b2d",
          lighten1: "ddecf6",
          lighten2: "f4f7f9"
        },
        secondary: {
          base: "#5f6062",
          darken1: "04070e",
          lighten1: "e5e5e5"
        },
        accent: "#78496a",
        error: "#b32317",
        info: "#005595",
        success: "#8a8d35",
        warning: "#d06f1a"
      }
    }
  }
});



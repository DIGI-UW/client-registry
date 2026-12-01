import js from "@eslint/js";
import pluginVue from "eslint-plugin-vue";
import globals from "globals";

export default [
  { ignores: ["node_modules/", "dist/"] },
  js.configs.recommended,
  ...pluginVue.configs["flat/vue2-essential"],
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.browser, ...globals.node }
    },
    rules: {
      "no-console": "off",
      // Vuetify 2 data-table slots are named like `item.date`, which this rule reads as modifiers.
      "vue/valid-v-slot": ["error", { allowModifiers: true }],
      "vue/multi-word-component-names": "off"
    }
  }
];

import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue2";

const backend = {
  target: "https://localhost:3000",
  secure: false,
  changeOrigin: true
};

export default defineConfig({
  base: "/crux/",
  plugins: [vue()],
  // vuelidate checks process.env.BUILD, which browsers don't have. Leaving it undefined selects
  // vuelidate's default build, as under the old webpack setup.
  define: {
    "process.env.BUILD": "undefined"
  },
  // Keeps the existing VUE_APP_* names in .env usable as import.meta.env.VUE_APP_*.
  envPrefix: ["VITE_", "VUE_APP_"],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url))
    }
  },
  css: {
    preprocessorOptions: {
      // Vuetify 2 reads its SASS variables from every component stylesheet, so the overrides
      // have to be prepended to each one. Vuetify 2's SASS predates the module system and
      // triggers sass deprecation warnings that we can't fix from here.
      sass: {
        additionalData: '@import "@/styles/variables.scss"\n',
        silenceDeprecations: ["import", "slash-div", "global-builtin", "color-functions", "if-function"],
        quietDeps: true
      },
      scss: {
        additionalData: '@import "@/styles/variables.scss";\n',
        silenceDeprecations: ["import", "slash-div", "global-builtin", "color-functions", "if-function"],
        quietDeps: true
      }
    }
  },
  build: {
    outDir: "../server/gui",
    emptyOutDir: true
  },
  server: {
    host: "localhost",
    proxy: {
      "/ocrux": backend,
      "/fhir": backend,
      "/tmp": backend
    }
  },
  test: {
    environment: "jsdom",
    env: { TZ: "America/New_York" }
  }
});

// @ts-check
import { defineConfig } from "astro/config";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { characterCheckout, characterStage, requirePreparedFrames, shinoPreparedExitSeconds, shinoWebsiteMotion } from "./scripts/character-checkout.mjs";

const shinoExitSeconds = shinoPreparedExitSeconds();
const shinoAnimation = Object.keys(shinoExitSeconds).length > 0;

export default defineConfig({
  // Set the base URL for the site.
  site: "https://yuyaasano.dev",
  // Fully static output. The chat API is a separate Worker (worker/index.ts, see wrangler.jsonc),
  // so no Astro adapter is needed.
  output: "static",
  // English at /, Japanese at /ja/. Pages for Japanese live in src/pages/ja/.
  i18n: {
    locales: ["en", "ja"],
    defaultLocale: "en",
    routing: { prefixDefaultLocale: false },
  },
  vite: {
    define: {
      __SHINO_CERTIFIED_PLAYBACK__: JSON.stringify(shinoAnimation),
      __SHINO_WEBSITE_MOTION__: JSON.stringify(shinoWebsiteMotion),
      __SHINO_PREPARED_EXIT_SECONDS__: JSON.stringify(shinoExitSeconds),
    },
    ...(shinoAnimation && {
      optimizeDeps: { exclude: ["@tonari/characters/react"] },
      plugins: [{
        name: "shino-prepared-playback",
        enforce: "pre",
        transform(source, id) {
          if (id !== characterStage) return;
          const prepared = requirePreparedFrames(source);
          if (!prepared) throw new Error("The shared avatar stage does not support certified Shino playback");
          return prepared;
        },
      }],
    }),
    resolve: {
      dedupe: ["react", "react-dom", "three"],
      ...(characterCheckout && {
        alias: {
          "@tonari/characters/react": join(characterCheckout, "src/react.ts"),
          "@tonari/characters/gestures": join(characterCheckout, "src/gestures.ts"),
          "@tonari/characters/models": join(characterCheckout, "src/models/bundled.ts"),
        },
      }),
    },
    ...(characterCheckout && {
      server: { fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), characterCheckout] } },
    }),
  },
});

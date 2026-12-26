import { defineConfig } from "wxt";
import { loadEnv } from "vite";

declare const process: { env: Record<string, string | undefined> };

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  // The side panel is shown only on YouTube Music tabs and hidden elsewhere by
  // toggling per-tab options at runtime (see src/side-panel-gating.ts).
  hooks: {
    "build:manifestGenerated"(_wxt, manifest) {
      delete manifest.side_panel;
    },
  },
  manifest: ({ mode }) => {
    const resolvedMode = mode === "production" ? "production" : "development";
    const fileEnv = loadEnv(resolvedMode, ".", "WXT_");
    const apiBaseUrl =
      process.env.WXT_PUBLIC_PARTY_API_BASE_URL ??
      fileEnv.WXT_PUBLIC_PARTY_API_BASE_URL ??
      "http://localhost:8787";
    const apiOrigin = new URL(apiBaseUrl).origin;

    if (
      resolvedMode === "production" &&
      !apiBaseUrl.startsWith("https://") &&
      process.env.WXT_ALLOW_INSECURE_API !== "true"
    ) {
      throw new Error(
        "Production extension builds require an HTTPS WXT_PUBLIC_PARTY_API_BASE_URL.",
      );
    }

    return {
      name: "TogetherTune for YouTube Music™",
      description:
        "Start a YouTube Music™ listening party, share a short code, and keep every browser on the same track. No account required.",
      minimum_chrome_version: "116",
      icons: {
        16: "icon/16.png",
        32: "icon/32.png",
        48: "icon/48.png",
        128: "icon/128.png",
      },
      action: {
        default_title: "Open TogetherTune",
        default_icon: {
          16: "icon/16.png",
          32: "icon/32.png",
          48: "icon/48.png",
          128: "icon/128.png",
        },
      },
      permissions: ["alarms", "contextMenus", "sidePanel", "storage"],
      host_permissions: ["https://music.youtube.com/*", `${apiOrigin}/*`],
      commands: {
        "rejoin-playback": {
          suggested_key: {
            default: "Alt+Shift+R",
          },
          description: "Rejoin the current party playback",
        },
      },
    };
  },
});

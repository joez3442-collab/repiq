import type { CapacitorConfig } from "@capacitor/cli";
import { readFileSync } from "node:fs";

const app = JSON.parse(readFileSync("app.config.json", "utf8"));

const config: CapacitorConfig = {
  appId: app.bundleId,
  appName: app.name,
  webDir: "www",
  backgroundColor: "#0e0f11",
  ios: { contentInset: "never" },
};
export default config;

// Copies the name and bundle ID from app.config.json into the iPhone project.
// With --release it also stops if a setting that a store build needs is missing.
import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url).pathname;
const config = JSON.parse(await readFile(root + "app.config.json", "utf8"));

if (process.argv.includes("--release")) {
  const missing = Object.keys(config).filter((k) => !config[k]);
  if (config.bundleId.startsWith("com.example.")) missing.push("bundleId");
  if (missing.length) {
    console.error("Fill these in app.config.json before a store build: " + missing.join(", "));
    process.exit(1);
  }
}

async function edit(path, pattern, value) {
  const before = await readFile(root + path, "utf8");
  if (!pattern.test(before)) throw new Error("Could not find the setting to change in " + path);
  await writeFile(root + path, before.replace(pattern, (_, head, tail) => head + value + tail));
}
const xml = config.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
await edit("ios/App/App/Info.plist", /(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, xml);
await edit("ios/App/App.xcodeproj/project.pbxproj", /(PRODUCT_BUNDLE_IDENTIFIER = )[^;]*(;)/g, config.bundleId);

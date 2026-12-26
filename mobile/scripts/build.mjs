// Puts the app into www/, filling in the name and settings from app.config.json.
import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url).pathname;
const test = process.argv.includes("--test");
const config = JSON.parse(await readFile(root + "app.config.json", "utf8"));
if (test) {
  Object.assign(config, {
    apiUrl: "http://localhost:4173/api", supabaseUrl: "http://localhost:4173", supabasePublishableKey: "test",
    privacyUrl: "https://example.com/privacy", supportUrl: "https://example.com/support",
  });
}
const out = root + (test ? "www-test" : "www");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const html = await readFile(root + "src/index.html", "utf8");
await writeFile(out + "/index.html", html.replaceAll("__APP_NAME__", esc(config.name)));

await build({
  entryPoints: [root + "src/native.js", root + "src/fonts.css"],
  bundle: true, minify: !test, outdir: out, target: "safari16", format: "iife",
  loader: { ".woff2": "file", ".woff": "empty" }, assetNames: "fonts/[name]",
  plugins: [{
    name: "app-config",
    setup(b) {
      b.onResolve({ filter: /^app-config$/ }, () => ({ path: "app-config", namespace: "app-config" }));
      b.onLoad({ filter: /.*/, namespace: "app-config" }, () => ({ contents: JSON.stringify(config), loader: "json" }));
    },
  }],
});
await cp(root + "src/icon.png", out + "/icon.png");
console.log("Built " + out);

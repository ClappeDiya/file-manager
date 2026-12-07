import { access, readFile } from "node:fs/promises";

const dist = new URL("../dist/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL(".vite/manifest.json", dist), "utf8"));
const entry = Object.values(manifest).find((chunk) => chunk.isEntry && chunk.src === "index.html");
const surfaces = ["src/App.tsx", "src/components/server/server-app.tsx"];

for (const surface of surfaces) {
  const chunk = manifest[surface];
  if (!entry?.dynamicImports?.includes(surface) || !chunk?.file) {
    throw new Error(`The production web entry cannot load ${surface}`);
  }
  await access(new URL(chunk.file, dist));
}

const updater = Object.entries(manifest).find(([key]) => key.includes("/plugin-updater/dist-js/index.js"));
if (!updater || !manifest["src/App.tsx"].dynamicImports?.includes(updater[0])) {
  throw new Error("The desktop bundle cannot load the Tauri updater plugin");
}
await access(new URL(updater[1].file, dist));
console.log("The production bundle contains both entry points and the desktop updater.");

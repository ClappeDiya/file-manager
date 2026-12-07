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
console.log("The production bundle contains both the desktop and headless entry points.");

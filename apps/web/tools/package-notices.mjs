// Run after the production Angular build, from the repository root.
import { stat } from "node:fs/promises";
import { join } from "node:path";

const base = "apps/web/dist/braid";
const web = join(base, "browser");
const [version, archive] = process.argv.slice(2);
const items = [
  ["LICENSE.txt", "braid license"],
  ["edit/third-party/ferrule-GPL-3.0-only.txt", "Ferrule license"],
  ["edit/third-party/dotnet-xml-name-tables-MIT.txt", "XML table attribution"],
  ["edit/third-party/rust-std-COPYRIGHT.html", "Rust library notices"],
  ["3rdpartylicenses.txt", "JavaScript bundle notices"],
];

await Bun.write(join(web, "LICENSE.txt"), Bun.file("LICENSE"), {
  createPath: false,
});
await Bun.write(
  join(web, "3rdpartylicenses.txt"),
  Bun.file(join(base, "3rdpartylicenses.txt")),
  { createPath: false },
);
for (const [path] of items) {
  const notice = await stat(join(web, path));
  if (!notice.isFile() || notice.size === 0)
    throw new Error(`Missing notice: ${path}`);
}
let section = `<ul>${items.map(([path, label]) => `<li><a href="${path}">${label}</a></li>`).join("")}</ul>`;
if (version || archive) {
  const url = new URL(archive);
  if (
    !/^v(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Expected release version and public HTTPS archive URL");
  const href = url.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  section += `<p><a href="${href}">Download corresponding source for braid ${version}</a> (compressed tar archive).</p>`;
}
const page = join(web, "licenses.html");
const html = await Bun.file(page).text();
if (!html.includes("<!-- release-assets -->"))
  throw new Error("No release asset insertion point");
await Bun.write(
  page,
  html.replace("<!-- release-assets -->", () => section),
  { createPath: false },
);

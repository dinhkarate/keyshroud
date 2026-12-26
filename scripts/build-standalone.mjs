// Builds keyshroud as one executable: its code and a Node.js, in one file (Node's single
// executable applications). Published for Windows x64 only, in the installer of
// dinhkarate/keyshroud-packages: winget takes no program that is a script for an installed
// Node.js, and Git Bash does not find a .cmd. On other systems the result is for the tests.
//
// Usage: node scripts/build-standalone.mjs [--package DIR] [--node FILE] [--out DIR]
//   --package  what to build from: an unpacked npm package, or this repository after
//              `npm run build` (the default)
//   --node     the Node.js to put in, of the version that runs this script (the default: that one)
//   --out      where the files go, as they have to be installed (default: standalone/)
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

const repository = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: { package: { type: "string", default: repository }, node: { type: "string", default: process.execPath }, out: { type: "string", default: "standalone" } } });
const from = resolve(values.package), node = resolve(values.node), out = resolve(values.out);
const pkg = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
const base = readFileSync(node);
const windows = base.toString("latin1", 0, 2) === "MZ";
// Beside node.exe in the Windows archive, one level up elsewhere.
const license = [join(dirname(node), "LICENSE"), join(dirname(node), "..", "LICENSE")].find((path) => existsSync(path) && /^Node\.js is licensed/.test(readFileSync(path, "utf8")));
if (!license) throw new Error(`No Node.js LICENSE near ${node}: it has to be passed on with the executable`);

// node.exe with keyshroud's icon and version details, and without the signature that no longer holds.
function named(data) {
  const exe = NtExecutable.from(data, { ignoreCert: true });
  const resources = NtExecutableResource.from(exe);
  const icons = Data.IconFile.from(readFileSync(join(from, "src", "keyshroud.ico"))).icons.map((icon) => icon.data);
  for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);
  const [version] = Resource.VersionInfo.fromEntries(resources.entries);
  for (const language of version.getAllLanguagesForStringValues()) {
    version.setFileVersion(pkg.version, language.lang);
    version.setProductVersion(pkg.version, language.lang);
    version.setStringValues(language, {
      CompanyName: "dinhkarate", ProductName: pkg.name, FileDescription: pkg.name, InternalName: pkg.name,
      OriginalFilename: `${pkg.name}.exe`, LegalCopyright: `${pkg.license} license. Contains Node.js ${process.version}: see LICENSE-node.txt.`,
    });
  }
  version.outputToResourceEntries(resources.entries);
  resources.outputResource(exe);
  return Buffer.from(exe.generate());
}

const work = mkdtempSync(join(tmpdir(), "keyshroud-standalone-"));
try {
  // One CommonJS file. Each module's import.meta.url becomes the executable's URL (core.ts knows
  // the standalone executable by that). Started through a link, its files are beside the real one;
  // a program that starts it by a \\?\ path (some do) gives it that form of its own path.
  const bundle = await build({
    entryPoints: [join(from, "dist", "cli.js")], bundle: true, write: false, platform: "node", format: "cjs",
    target: `node${process.versions.node}`, logLevel: "warning", define: { "import.meta.url": "__executableUrl", __version: JSON.stringify(pkg.version) },
    banner: { js: [
      String.raw`process.execPath = require("node:fs").realpathSync(process.execPath.replace(/^\\\\\?\\(UNC\\)?/, (_, unc) => unc ? "\\\\" : ""));`,
      `const __executableUrl = require("node:url").pathToFileURL(process.execPath).href;`,
    ].join("\n") },
  });
  const main = join(work, "keyshroud.cjs");
  writeFileSync(main, bundle.outputFiles[0].text.replace(/^#!.*\n/, ""));
  const runtime = join(work, "node");
  writeFileSync(runtime, windows ? named(base) : base, { mode: 0o755 });

  rmSync(join(out, "bin"), { recursive: true, force: true });
  for (const dir of ["bin", "src"]) mkdirSync(join(out, dir), { recursive: true });
  const executable = join(out, "bin", windows ? "keyshroud.exe" : "keyshroud");
  const config = join(work, "sea.json");
  writeFileSync(config, JSON.stringify({
    main, output: executable, executable: runtime, disableExperimentalSEAWarning: true,
    // The code cache is only good for the very Node.js that made it.
    useCodeCache: node === process.execPath,
    // NODE_OPTIONS is meant for the Node.js of the user's own programs.
    execArgvExtension: "none",
  }));
  execFileSync(process.execPath, ["--build-sea", config], { stdio: ["ignore", "ignore", "inherit"] });
  // What the executable reads from where it is installed, the skill for agents, and the licences.
  for (const file of ["package.json", "src/keyshroud.ico", "skills", "LICENSE"]) cpSync(join(from, file), join(out, file), { recursive: true });
  copyFileSync(license, join(out, "LICENSE-node.txt"));
  console.log(`${executable}: ${pkg.name} ${pkg.version} with Node.js ${process.version}`);
} finally { rmSync(work, { recursive: true, force: true }); }

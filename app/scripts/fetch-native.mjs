// Before `electron-builder` packs (it copies node_modules as they are), put in the native LanceDB packages of every
// target: npm only installs the one for the Mac it runs on. LanceDB has no Intel-Mac build (Deep search is off there).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const lance = JSON.parse(fs.readFileSync(path.join(root, "node_modules/@lancedb/lancedb/package.json"), "utf8"));
const WANTED = ["darwin-arm64", "win32-x64-msvc", "win32-arm64-msvc"].map((s) => `@lancedb/lancedb-${s}`);

for (const name of WANTED) {
  const dest = path.join(root, "node_modules", name);
  const version = lance.optionalDependencies?.[name];
  if (!version) throw new Error(`${name} is not a LanceDB ${lance.version} platform package`);
  if (fs.existsSync(path.join(dest, "package.json")) && JSON.parse(fs.readFileSync(path.join(dest, "package.json"), "utf8")).version === version) continue;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-native-"));
  const tgz = execFileSync("npm", ["pack", `${name}@${version}`, "--pack-destination", tmp, "--silent"], { encoding: "utf8" }).trim().split("\n").pop();
  execFileSync("tar", ["-xzf", path.join(tmp, tgz), "-C", tmp]);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(path.join(tmp, "package"), dest);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`[fetch-native] ${name}@${version}`);
}

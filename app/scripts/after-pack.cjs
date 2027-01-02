// electron-builder hook, after the app is assembled and before the .dmg / .zip are made.
// Builds are not signed with an Apple certificate, so electron-builder leaves Electron's original stub signature,
// which no longer matches the renamed, repacked app — macOS then calls a downloaded copy "damaged" and offers no way
// to open it. An ad-hoc signature over the whole bundle makes it a valid unsigned app instead: macOS shows the
// normal "can't verify the developer" message, with Open Anyway in System Settings → Privacy & Security.
const { execFileSync } = require("node:child_process");
const path = require("node:path");

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  console.log(`  • ad-hoc signed and verified  ${path.basename(app)}`);
};

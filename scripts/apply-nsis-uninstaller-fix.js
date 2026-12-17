/**
 * electron-builder on Windows runs the unsigned NSIS stub to extract the uninstaller.
 * That spawn often fails with "spawn UNKNOWN" (Defender/AV/UAC).
 * Prefer UninstallerReader binary extraction on win32 instead.
 */
const fs = require("fs");
const path = require("path");

const target = path.join(
  __dirname,
  "..",
  "node_modules",
  "app-builder-lib",
  "out",
  "targets",
  "nsis",
  "NsisTarget.js"
);

if (!fs.existsSync(target)) {
  console.warn("[nsis-fix] NsisTarget.js not found, skip");
  process.exit(0);
}

let source = fs.readFileSync(target, "utf8");

if (source.includes("UninstallerReader failed (")) {
  console.log("[nsis-fix] already applied");
  process.exit(0);
}

const needle = `        // http://forums.winamp.com/showthread.php?p=3078545
        if ((0, macosVersion_1.isMacOsCatalina)()) {
            try {
                await nsisUtil_1.UninstallerReader.exec(installerPath, uninstallerPath);
            }
            catch (error) {
                builder_util_1.log.warn(\`packager.vm is used: \${error.message}\`);
                const vm = await packager.vm.value;
                await vm.exec(installerPath, []);
                // Parallels VM can exit after command execution, but NSIS continue to be running
                let i = 0;
                while (!(await (0, fs_1.exists)(uninstallerPath)) && i++ < 100) {
                    // noinspection JSUnusedLocalSymbols
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    await new Promise((resolve, _reject) => setTimeout(resolve, 300));
                }
            }
        }
        else {
            await (0, wine_1.execWine)(installerPath, null, [], { env: { __COMPAT_LAYER: "RunAsInvoker" } });
        }`;

const replacement = `        // http://forums.winamp.com/showthread.php?p=3078545
        // On Windows, spawning the unsigned stub installer often fails with "spawn UNKNOWN"
        // (Defender/AV/UAC). Prefer binary uninstaller extraction; fall back to running the stub.
        if ((0, macosVersion_1.isMacOsCatalina)() || process.platform === "win32") {
            try {
                await nsisUtil_1.UninstallerReader.exec(installerPath, uninstallerPath);
            }
            catch (error) {
                if (process.platform === "win32") {
                    builder_util_1.log.warn(\`UninstallerReader failed (\${error.message}); falling back to stub execution\`);
                    await (0, wine_1.execWine)(installerPath, null, [], { env: { __COMPAT_LAYER: "RunAsInvoker" } });
                }
                else {
                    builder_util_1.log.warn(\`packager.vm is used: \${error.message}\`);
                    const vm = await packager.vm.value;
                    await vm.exec(installerPath, []);
                    // Parallels VM can exit after command execution, but NSIS continue to be running
                    let i = 0;
                    while (!(await (0, fs_1.exists)(uninstallerPath)) && i++ < 100) {
                        // noinspection JSUnusedLocalSymbols
                        // eslint-disable-next-line @typescript-eslint/no-unused-vars
                        await new Promise((resolve, _reject) => setTimeout(resolve, 300));
                    }
                }
            }
        }
        else {
            await (0, wine_1.execWine)(installerPath, null, [], { env: { __COMPAT_LAYER: "RunAsInvoker" } });
        }`;

if (!source.includes(needle)) {
  console.warn("[nsis-fix] expected code not found (electron-builder version may differ); continuing");
  process.exit(0);
}

fs.writeFileSync(target, source.replace(needle, replacement), "utf8");
console.log("[nsis-fix] applied to NsisTarget.js");

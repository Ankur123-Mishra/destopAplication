/**
 * Cross-platform Windows NSIS packer.
 * Works on macOS and Windows, produces an installer whose uninstaller passes
 * the NSIS integrity check, and swaps in the Windows canvas native binaries
 * when the Setup EXE is built on a Mac.
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const zlib = require("zlib");

const root = path.join(__dirname, "..");
const releaseDir = path.join(root, "release");
const unpackedDir = path.join(releaseDir, "win-unpacked");
const canvasCacheDir = path.join(root, ".cache", "canvas-win32-x64");
const canvasVersion = require(path.join(root, "node_modules", "canvas", "package.json")).version;
const canvasPrebuildUrl = `https://github.com/Automattic/node-canvas/releases/download/v${canvasVersion}/canvas-v${canvasVersion}-napi-v7-win32-x64.tar.gz`;

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const request = (currentUrl) => {
      https
        .get(currentUrl, (response) => {
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            response.resume();
            request(response.headers.location);
            return;
          }
          if (response.statusCode !== 200) {
            reject(new Error(`Download failed (${response.statusCode}): ${currentUrl}`));
            return;
          }
          response.pipe(file);
          file.on("finish", () => file.close(resolve));
        })
        .on("error", reject);
    };
    request(url);
  });
}

function extractTarGz(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = spawnSync("tar", ["-xzf", archivePath, "-C", destDir], { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`Failed to extract ${archivePath}`);
  }
}

function findCanvasReleaseDir(startDir) {
  const matches = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === "canvas.node") {
        matches.push(path.dirname(full));
      }
    }
  };
  walk(startDir);
  return matches[0] || null;
}

async function ensureWindowsCanvasPrebuild() {
  const existing = findCanvasReleaseDir(canvasCacheDir);
  if (existing) {
    return existing;
  }

  fs.mkdirSync(canvasCacheDir, { recursive: true });
  const archivePath = path.join(canvasCacheDir, "canvas-win32-x64.tar.gz");
  console.log(`[pack:win] downloading Windows canvas prebuild ${canvasVersion}`);
  await download(canvasPrebuildUrl, archivePath);
  extractTarGz(archivePath, canvasCacheDir);
  const releaseDirFound = findCanvasReleaseDir(canvasCacheDir);
  if (!releaseDirFound) {
    throw new Error("Windows canvas prebuild did not contain canvas.node");
  }
  return releaseDirFound;
}

function copyDirContents(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyDirContents(from, to);
    } else {
      fs.copyFileSync(from, to);
    }
  }
}

function installWindowsCanvas(unpackedAppDir, windowsCanvasDir) {
  const destinations = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === "canvas.node") {
        destinations.push(path.dirname(full));
      }
    }
  };
  walk(unpackedAppDir);

  if (destinations.length === 0) {
    throw new Error("Packaged app is missing canvas.node");
  }

  for (const dest of destinations) {
    for (const entry of fs.readdirSync(dest)) {
      fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
    }
    copyDirContents(windowsCanvasDir, dest);
    console.log(`[pack:win] installed Windows canvas binaries into ${path.relative(root, dest)}`);
  }
}

function findFileRecursive(startDir, predicate) {
  const matches = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (predicate(entry.name, full)) matches.push(full);
    }
  };
  walk(startDir);
  return matches;
}

function verifyNsisExecutable(exePath) {
  const data = fs.readFileSync(exePath);
  const signature = Buffer.from([0xef, 0xbe, 0xad, 0xde, 0x4e, 0x75, 0x6c, 0x6c, 0x73, 0x6f, 0x66, 0x74, 0x49, 0x6e, 0x73, 0x74]);
  for (let offset = 0; offset < data.length; offset += 512) {
    if (offset + 28 > data.length) break;
    if ((data.readUInt32LE(offset) & ~15) !== 0) continue;
    if (!data.subarray(offset + 4, offset + 20).equals(signature)) continue;
    const flags = data.readUInt32LE(offset);
    if ((flags & 8) === 0 && (flags & 4) !== 0) {
      return;
    }
    const lengthOfAllFollowingData = data.readUInt32LE(offset + 24);
    const crcOffset = offset + lengthOfAllFollowingData - 4;
    if (crcOffset + 4 > data.length) {
      throw new Error(`NSIS integrity check failed for ${path.basename(exePath)}: truncated CRC`);
    }
    const actual = zlib.crc32(data.subarray(offset === 0 ? 0 : 512, crcOffset));
    const expected = data.readUInt32LE(crcOffset);
    if (actual !== expected) {
      throw new Error(
        `NSIS integrity check failed for ${path.basename(exePath)}: CRC32 is 0x${actual.toString(16)}, expected 0x${expected.toString(16)}`
      );
    }
    return;
  }
  throw new Error(`NSIS header not found in ${path.basename(exePath)}`);
}

function nsisOffsetOf(buffer) {
  const eLfanew = buffer.readUInt32LE(0x3c);
  const numberOfSections = buffer.readUInt16LE(eLfanew + 6);
  const sizeOfOptionalHeader = buffer.readUInt16LE(eLfanew + 20);
  let sectionOffset = eLfanew + 24 + sizeOfOptionalHeader;
  let nsisOffset = 0;
  for (let i = 0; i < numberOfSections; i++) {
    const rawSize = buffer.readUInt32LE(sectionOffset + 16);
    const rawPointer = buffer.readUInt32LE(sectionOffset + 20);
    nsisOffset = Math.max(nsisOffset, rawPointer + rawSize);
    sectionOffset += 40;
  }
  return nsisOffset;
}

function verifyUninstallerInSetup(setupPath) {
  verifyNsisExecutable(setupPath);

  const setup = fs.readFileSync(setupPath);
  const nsisOffset = nsisOffsetOf(setup);
  let position = nsisOffset + 28;
  let foundUninstaller = false;

  while (position + 4 <= setup.length) {
    let size = setup.readUInt32LE(position);
    position += 4;
    const compressed = (size & 0x80000000) !== 0;
    size &= 0x7fffffff;
    if (size === 0 || position + size > setup.length) break;
    let block = setup.subarray(position, position + size);
    position += size;
    if (compressed) {
      try {
        block = zlib.inflateRawSync(block);
      } catch {
        continue;
      }
    }
    if (block.length > 1024 && block[0] === 0x4d && block[1] === 0x5a) {
      try {
        verifyNsisExecutableBuffer(block, "embedded-uninstaller");
        const flagsOffset = (() => {
          const signature = Buffer.from([0xef, 0xbe, 0xad, 0xde, 0x4e, 0x75, 0x6c, 0x6c, 0x73, 0x6f, 0x66, 0x74, 0x49, 0x6e, 0x73, 0x74]);
          for (let offset = 0; offset < block.length; offset += 512) {
            if (offset + 28 > block.length) break;
            if ((block.readUInt32LE(offset) & ~15) !== 0) continue;
            if (block.subarray(offset + 4, offset + 20).equals(signature)) return offset;
          }
          return -1;
        })();
        if (flagsOffset >= 0 && (block.readUInt32LE(flagsOffset) & 1) !== 0) {
          foundUninstaller = true;
          console.log("[pack:win] embedded uninstaller CRC check passed");
        }
      } catch {
        // Other embedded PE helpers such as elevate.exe are not NSIS uninstallers.
      }
    }
  }

  if (!foundUninstaller) {
    throw new Error("Setup EXE does not contain a valid NSIS uninstaller");
  }
}

function verifyNsisExecutableBuffer(data, label) {
  const signature = Buffer.from([0xef, 0xbe, 0xad, 0xde, 0x4e, 0x75, 0x6c, 0x6c, 0x73, 0x6f, 0x66, 0x74, 0x49, 0x6e, 0x73, 0x74]);
  for (let offset = 0; offset < data.length; offset += 512) {
    if (offset + 28 > data.length) break;
    if ((data.readUInt32LE(offset) & ~15) !== 0) continue;
    if (!data.subarray(offset + 4, offset + 20).equals(signature)) continue;
    const flags = data.readUInt32LE(offset);
    if ((flags & 8) === 0 && (flags & 4) !== 0) {
      return;
    }
    const lengthOfAllFollowingData = data.readUInt32LE(offset + 24);
    const crcOffset = offset + lengthOfAllFollowingData - 4;
    const actual = zlib.crc32(data.subarray(offset === 0 ? 0 : 512, crcOffset));
    const expected = data.readUInt32LE(crcOffset);
    if (actual !== expected) {
      throw new Error(`${label} CRC mismatch`);
    }
    return;
  }
  throw new Error(`${label} is not an NSIS executable`);
}

function restoreHostCanvas() {
  if (process.platform === "win32") return;
  console.log("[pack:win] restoring host canvas binary for local development");
  const canvasDir = path.join(root, "node_modules", "canvas");
  const result = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["prebuild-install", "-r", "napi"], {
    cwd: canvasDir,
    stdio: "inherit",
  });
  const releaseDirCanvas = path.join(canvasDir, "build", "Release");
  if (fs.existsSync(releaseDirCanvas)) {
    for (const entry of fs.readdirSync(releaseDirCanvas)) {
      if (entry.endsWith(".dll")) {
        fs.rmSync(path.join(releaseDirCanvas, entry), { force: true });
      }
    }
  }
  if (result.status !== 0) {
    console.warn("[pack:win] could not restore host canvas binary; run npm rebuild canvas");
  }
}

function findSetupExe() {
  const files = fs.readdirSync(releaseDir).filter((name) => name.endsWith(".exe") && /setup/i.test(name));
  if (files.length === 0) {
    throw new Error("Setup EXE was not produced in release/");
  }
  files.sort();
  return path.join(releaseDir, files[files.length - 1]);
}

async function main() {
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";

  run(process.execPath, [path.join(__dirname, "create-app-icon.js")]);
  run(process.execPath, [path.join(__dirname, "fix-nsis-uninstaller-reader.js")]);
  run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"]);

  const windowsCanvasDir = await ensureWindowsCanvasPrebuild();

  run(process.platform === "win32" ? "npx.cmd" : "npx", ["electron-builder", "--win", "--x64", "--dir"], {
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  });

  if (!fs.existsSync(unpackedDir)) {
    throw new Error("release/win-unpacked was not created");
  }

  installWindowsCanvas(unpackedDir, windowsCanvasDir);

  run(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["electron-builder", "--win", "nsis", "--x64", "--prepackaged", unpackedDir],
    { CSC_IDENTITY_AUTO_DISCOVERY: "false" }
  );

  const setupPath = findSetupExe();
  verifyUninstallerInSetup(setupPath);
  const sizeMb = (fs.statSync(setupPath).size / (1024 * 1024)).toFixed(1);
  console.log(`[pack:win] ready: ${setupPath} (${sizeMb} MB)`);
}

main()
  .catch((error) => {
    console.error(`[pack:win] ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    restoreHostCanvas();
  });

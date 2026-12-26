/**
 * electron-builder 24.13.3 extracts the NSIS uninstaller with UninstallerReader
 * on macOS (and this project previously forced that path on Windows too).
 * The stock reader copies the installer exehead without applying the
 * uninstaller icon patch, so the installed Uninstall.exe fails CRC with:
 *   "Installer integrity check has failed"
 *
 * This patch applies the icon records the same way NSIS WriteUninstaller does,
 * then verifies the uninstaller CRC before the build succeeds.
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
  "nsisUtil.js"
);

if (!fs.existsSync(target)) {
  console.warn("[nsis-uninstaller] nsisUtil.js not found, skip");
  process.exit(0);
}

let source = fs.readFileSync(target, "utf8");

if (source.includes("applyUninstallerIconData(") && source.includes("verifyNsisIntegrity(")) {
  console.log("[nsis-uninstaller] reader patch already applied");
  process.exit(0);
}

const start = source.indexOf("class UninstallerReader {");
const end = source.indexOf("exports.UninstallerReader = UninstallerReader;");

if (start < 0 || end < 0 || end <= start) {
  console.error("[nsis-uninstaller] UninstallerReader block not found; electron-builder version may differ");
  process.exit(1);
}

const replacement = `const NSIS_FIRST_HEADER_SIZE = 28;
const NSIS_SIGNATURE_BUFFER = Buffer.from([0xef, 0xbe, 0xad, 0xde, 0x4e, 0x75, 0x6c, 0x6c, 0x73, 0x6f, 0x66, 0x74, 0x49, 0x6e, 0x73, 0x74]);
const FH_FLAGS_MASK = 15;
const FH_FLAGS_UNINSTALL = 1;
const FH_FLAGS_NO_CRC = 4;
const FH_FLAGS_FORCE_CRC = 8;
function isNsisFirstHeader(data, offset) {
    return (offset + NSIS_FIRST_HEADER_SIZE <= data.length &&
        (data.readUInt32LE(offset) & ~FH_FLAGS_MASK) === 0 &&
        data.subarray(offset + 4, offset + 4 + NSIS_SIGNATURE_BUFFER.length).equals(NSIS_SIGNATURE_BUFFER));
}
function applyUninstallerIconData(executable, iconData) {
    let position = 0;
    while (position < iconData.length && iconData[position] !== 0) {
        if (position + 8 > iconData.length) {
            throw new Error("Truncated uninstaller icon data.");
        }
        const size = iconData.readUInt32LE(position);
        const offset = iconData.readUInt32LE(position + 4);
        position += 8;
        if (position + size > iconData.length || offset + size > executable.length) {
            throw new Error("Invalid uninstaller icon data.");
        }
        iconData.copy(executable, offset, position, position + size);
        position += size;
    }
    if (position >= iconData.length) {
        throw new Error("Uninstaller icon data is not terminated.");
    }
}
function verifyNsisIntegrity(data) {
    for (let offset = 0; offset < data.length; offset += 512) {
        if (!isNsisFirstHeader(data, offset)) {
            continue;
        }
        const flags = data.readUInt32LE(offset);
        if ((flags & FH_FLAGS_FORCE_CRC) === 0 && (flags & FH_FLAGS_NO_CRC) !== 0) {
            return;
        }
        const lengthOfAllFollowingData = data.readUInt32LE(offset + 24);
        if (lengthOfAllFollowingData < NSIS_FIRST_HEADER_SIZE + 4 || lengthOfAllFollowingData > data.length - offset) {
            throw new Error("NSIS integrity check failed: data length mismatch.");
        }
        const crcOffset = offset + lengthOfAllFollowingData - 4;
        const actual = zlib.crc32(data.subarray(offset === 0 ? 0 : 512, crcOffset));
        const expected = data.readUInt32LE(crcOffset);
        if (actual !== expected) {
            throw new Error(\`NSIS integrity check failed: CRC32 is 0x\${actual.toString(16)}, expected 0x\${expected.toString(16)}.\`);
        }
        return;
    }
    throw new Error("NSIS integrity check failed: NSIS header not found.");
}
class UninstallerReader {
    static async exec(installerPath, uninstallerPath) {
        const buffer = await fs.readFile(installerPath);
        const reader = new BinaryReader(buffer);
        if (!reader.match([0x4d, 0x5a])) {
            throw new Error("Invalid 'MZ' signature.");
        }
        reader.skip(58);
        reader.skip(reader.uint32() - reader.position);
        if (!reader.match([0x50, 0x45, 0x00, 0x00])) {
            throw new Error("Invalid 'PE' signature.");
        }
        reader.skip(2);
        const numberOfSections = reader.uint16();
        reader.skip(12);
        const sizeOfOptionalHeader = reader.uint16();
        reader.skip(2);
        reader.skip(sizeOfOptionalHeader);
        let nsisOffset = 0;
        for (let i = 0; i < numberOfSections; i++) {
            const name = reader.string(8);
            reader.skip(8);
            const rawSize = reader.uint32();
            const rawPointer = reader.uint32();
            reader.skip(16);
            switch (name) {
                case ".text":
                case ".rdata":
                case ".data":
                case ".rsrc": {
                    nsisOffset = Math.max(rawPointer + rawSize, nsisOffset);
                    break;
                }
                default: {
                    if (rawPointer !== 0 && rawSize !== 0) {
                        throw new Error("Unsupported section '" + name + "'.");
                    }
                    break;
                }
            }
        }
        if (nsisOffset === 0 || nsisOffset >= buffer.length) {
            throw new Error("No NSIS data after the executable sections.");
        }
        const executable = Buffer.from(buffer.subarray(0, nsisOffset));
        const nsisSize = buffer.length - nsisOffset;
        const nsisReader = new BinaryReader(buffer.subarray(nsisOffset, nsisOffset + nsisSize));
        if (!isNsisFirstHeader(buffer, nsisOffset)) {
            throw new Error("Invalid signature.");
        }
        nsisReader.skip(NSIS_FIRST_HEADER_SIZE - 4);
        if (nsisSize !== nsisReader.uint32()) {
            throw new Error("Size mismatch.");
        }
        let iconData = null;
        let innerBuffer = null;
        let previousBlock = null;
        while (true) {
            let size = nsisReader.uint32();
            const compressed = (size & 0x80000000) !== 0;
            size = size & 0x7fffffff;
            if (size === 0 || nsisReader.position + size > nsisReader.length || nsisReader.position >= nsisReader.length) {
                break;
            }
            let block = nsisReader.bytes(size);
            if (compressed) {
                block = zlib.inflateRawSync(block);
            }
            if (isNsisFirstHeader(block, 0) && (block.readUInt32LE(0) & FH_FLAGS_UNINSTALL) !== 0) {
                if (innerBuffer) {
                    throw new Error("Multiple inner blocks.");
                }
                innerBuffer = block;
                iconData = previousBlock;
            }
            previousBlock = block;
        }
        if (!innerBuffer || !iconData) {
            throw new Error("Inner block not found.");
        }
        applyUninstallerIconData(executable, iconData);
        const uninstaller = Buffer.concat([executable, innerBuffer]);
        verifyNsisIntegrity(uninstaller);
        await fs.writeFile(uninstallerPath, uninstaller);
    }
}
`;

source = source.slice(0, start) + replacement + source.slice(end);
fs.writeFileSync(target, source, "utf8");
console.log("[nsis-uninstaller] patched UninstallerReader in nsisUtil.js");

/**
 * Creates build/icon.png and build/icon.ico used by the Windows installer
 * and uninstaller. electron-builder converts the PNG when needed.
 */
const fs = require("fs");
const path = require("path");
const { createCanvas } = require("canvas");

const buildDir = path.join(__dirname, "..", "build");
const pngPath = path.join(buildDir, "icon.png");
const icoPath = path.join(buildDir, "icon.ico");

function drawIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  const radius = Math.round(size * 0.18);

  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = "#1d4ed8";
  roundRect(ctx, 0, 0, size, size, radius);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  const lensX = size * 0.5;
  const lensY = size * 0.48;
  const lensR = size * 0.2;
  ctx.beginPath();
  ctx.arc(lensX, lensY, lensR, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#1d4ed8";
  ctx.beginPath();
  ctx.arc(lensX, lensY, lensR * 0.55, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(lensX + lensR * 0.28, lensY - lensR * 0.28, lensR * 0.16, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#dbeafe";
  roundRect(ctx, size * 0.22, size * 0.72, size * 0.56, size * 0.1, size * 0.04);
  ctx.fill();

  return canvas.toBuffer("image/png");
}

function roundRect(ctx, x, y, width, height, radius) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

function pngsToIco(pngBuffers) {
  const count = pngBuffers.length;
  const headerSize = 6 + count * 16;
  let offset = headerSize;
  const entries = pngBuffers.map((png) => {
    const entry = { png, offset, size: png.length };
    offset += png.length;
    return entry;
  });

  const out = Buffer.alloc(offset);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(count, 4);

  entries.forEach((entry, index) => {
    const width = entry.png.readUInt32BE(16);
    const height = entry.png.readUInt32BE(20);
    const dir = 6 + index * 16;
    out.writeUInt8(width >= 256 ? 0 : width, dir);
    out.writeUInt8(height >= 256 ? 0 : height, dir + 1);
    out.writeUInt8(0, dir + 2);
    out.writeUInt8(0, dir + 3);
    out.writeUInt16LE(1, dir + 4);
    out.writeUInt16LE(32, dir + 6);
    out.writeUInt32LE(entry.size, dir + 8);
    out.writeUInt32LE(entry.offset, dir + 12);
    entry.png.copy(out, entry.offset);
  });

  return out;
}

fs.mkdirSync(buildDir, { recursive: true });
const sizes = [16, 32, 48, 64, 128, 256];
const pngs = sizes.map(drawIcon);
fs.writeFileSync(pngPath, pngs[pngs.length - 1]);
fs.writeFileSync(icoPath, pngsToIco(pngs));
console.log(`[icon] wrote ${path.relative(process.cwd(), pngPath)} and ${path.relative(process.cwd(), icoPath)}`);

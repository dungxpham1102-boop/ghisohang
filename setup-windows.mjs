import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const appDir = path.join(root, "app");
const vendorDir = path.join(appDir, "vendor");
const templatesDir = path.join(appDir, "templates");
const buildDir = path.join(root, "build");
const indexPath = path.join(appDir, "index.html");

const VENDOR_LIBS = [
  {
    name: "xlsx.full.min.js",
    url: "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js",
  },
  {
    name: "zxing.min.js",
    url: "https://cdn.jsdelivr.net/npm/@zxing/library@0.23.0/umd/index.min.js",
  },
  {
    name: "jszip.min.js",
    url: "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.2/jszip.min.js",
  },
  {
    name: "JsBarcode.all.min.js",
    url: "https://cdnjs.cloudflare.com/ajax/libs/jsbarcode/3.12.3/JsBarcode.all.min.js",
  },
  {
    name: "firebase-app-compat.js",
    url: "https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js",
  },
  {
    name: "firebase-auth-compat.js",
    url: "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js",
  },
  {
    name: "firebase-firestore-compat.js",
    url: "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js",
  },
];

async function bundleOfflineLibs() {
  if (!fs.existsSync(indexPath)) {
    throw new Error("Không tìm thấy app/index.html");
  }
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.mkdirSync(templatesDir, { recursive: true });

  let html = fs.readFileSync(indexPath, "utf8");
  for (const lib of VENDOR_LIBS) {
    const outFile = path.join(vendorDir, lib.name);
    if (!fs.existsSync(outFile)) {
      try {
        console.log("Đang tải thư viện offline:", lib.name);
        const res = await fetch(lib.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        fs.writeFileSync(outFile, text, "utf8");
      } catch (err) {
        console.warn("Bỏ qua tải offline", lib.name, err.message);
        continue;
      }
    }
    html = html.replace(lib.url, `./vendor/${lib.name}`);
  }
  fs.writeFileSync(indexPath, html, "utf8");
}

function wrapPngAsIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (const item of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(item.size >= 256 ? 0 : item.size, 0);
    entry.writeUInt8(item.size >= 256 ? 0 : item.size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(item.buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += item.buf.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffers.map((p) => p.buf)]);
}

function extractBase64PngFromHtml(html) {
  const mMan = html.match(/<link\s+rel=["']manifest["'][^>]*href=["']data:application\/manifest\+json;base64,([^"']+)["']/i);
  if (mMan) {
    try {
      const man = JSON.parse(Buffer.from(mMan[1], "base64").toString("utf8"));
      const src = man && Array.isArray(man.icons) && man.icons[0] && man.icons[0].src;
      if (src && src.startsWith("data:image/png;base64,")) {
        return Buffer.from(src.slice("data:image/png;base64,".length), "base64");
      }
    } catch (_) {}
  }
  const mIcon = html.match(/<link\s+rel=["']icon["'][^>]*href=["']data:image\/png;base64,([^"']+)["']/i);
  if (mIcon) return Buffer.from(mIcon[1], "base64");
  return null;
}

function buildAppIcon() {
  fs.mkdirSync(buildDir, { recursive: true });
  const icoPath = path.join(buildDir, "icon.ico");
  const pngOutPath = path.join(buildDir, "icon.png");
  if (fs.existsSync(icoPath)) return;

  const html = fs.readFileSync(indexPath, "utf8");
  const pngBuf = extractBase64PngFromHtml(html);
  if (!pngBuf) {
    console.warn("Không tìm thấy icon base64 trong app/index.html.");
    return;
  }

  const rawPngPath = path.join(buildDir, "icon-raw.png");
  fs.writeFileSync(rawPngPath, pngBuf);

  if (process.platform === "win32") {
    const p16 = path.join(buildDir, "icon-16.png");
    const p32 = path.join(buildDir, "icon-32.png");
    const p48 = path.join(buildDir, "icon-48.png");
    const p256 = path.join(buildDir, "icon-256.png");
    const psCmd = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${rawPngPath.replace(/'/g, "''")}')
foreach ($pair in @(@(16,'${p16.replace(/'/g, "''")}'), @(32,'${p32.replace(/'/g, "''")}'), @(48,'${p48.replace(/'/g, "''")}'), @(256,'${p256.replace(/'/g, "''")}'))) {
  $sz = $pair[0]; $out = $pair[1]
  $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.DrawImage($src, 0, 0, $sz, $sz)
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
}
$src.Dispose()
`;
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], {
        stdio: "inherit",
      });
      const buf256 = fs.readFileSync(p256);
      const icoBuf = wrapPngAsIco([
        { size: 16, buf: fs.readFileSync(p16) },
        { size: 32, buf: fs.readFileSync(p32) },
        { size: 48, buf: fs.readFileSync(p48) },
        { size: 256, buf: buf256 },
      ]);
      fs.writeFileSync(icoPath, icoBuf);
      fs.writeFileSync(pngOutPath, buf256);
      for (const tmp of [rawPngPath, p16, p32, p48, p256]) {
        try {
          fs.unlinkSync(tmp);
        } catch (_) {}
      }
      console.log("Đã tạo icon chuẩn Windows:", path.relative(root, icoPath));
      return;
    } catch (err) {
      console.warn("Không tạo được icon .ico tự động:", err.message);
    }
  }
}

function writeUpdateBundleMeta() {
  if (!fs.existsSync(indexPath)) return;
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch (_) {}

  const htmlBuf = fs.readFileSync(indexPath);
  const sha256 = crypto.createHash("sha256").update(htmlBuf).digest("hex");
  const version = String(pkg.version || "1.0.0");
  const shellVersion = Number(pkg.gshUpdate && pkg.gshUpdate.shellVersion) || 1;
  const setupAssetName =
    (pkg.gshUpdate && pkg.gshUpdate.setupAssetName) ||
    (pkg.build && pkg.build.nsis && pkg.build.nsis.artifactName
      ? String(pkg.build.nsis.artifactName).replace("${version}", version).replace("${arch}", "x64").replace("${ext}", "exe")
      : "GhiSoHang-Setup-1.0.0-x64.exe");
  const builtAt = new Date().toISOString();

  fs.writeFileSync(
    path.join(appDir, "build-meta.json"),
    JSON.stringify({ version, shellVersion, sha256, builtAt }, null, 2) + "\n",
    "utf8"
  );

  const distUpdateDir = path.join(root, "dist-update");
  fs.mkdirSync(distUpdateDir, { recursive: true });
  fs.copyFileSync(indexPath, path.join(distUpdateDir, "app-bundle.html"));
  fs.writeFileSync(
    path.join(distUpdateDir, "app-update.json"),
    JSON.stringify(
      {
        version,
        minShellVersion: shellVersion,
        sha256,
        size: htmlBuf.length,
        builtAt,
        setupAssetName,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  console.log("Đã tạo gói cập nhật nhẹ dist-update/app-update.json (" + sha256.slice(0, 12) + ").");
}

function checkVisnamTemplates() {
  const expected = ["HoadonBH_FileMau.xlsx", "Hoadon_FileMau.xlsx", "Hoadon_CK_FileMau.xlsx"];
  const missing = expected.filter((f) => !fs.existsSync(path.join(templatesDir, f)));
  if (missing.length > 0) {
    console.warn("\n[LƯU Ý] Thư mục app/templates/ còn thiếu các file mẫu Visnam:");
    for (const f of missing) {
      console.warn("  - app/templates/" + f);
    }
    console.warn("Hãy chép 3 file mẫu Excel này vào thư mục app/templates/ trước khi chạy npm run build nếu cần tải mẫu offline trong app.\n");
  }
}

async function main() {
  await bundleOfflineLibs();
  buildAppIcon();
  writeUpdateBundleMeta();
  checkVisnamTemplates();
  console.log("Hoàn tất chuẩn bị! Chạy thử: npm start  |  Đóng gói .exe: npm run build");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

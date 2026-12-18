import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const MAX_ASAR_BYTES = 6 * 1024 * 1024;
const REQUIRED_KATAGO_FILES = ['katago.exe', 'kata1-b6c96.txt.gz', 'analysis.cfg'];

const FORBIDDEN_DIST_TOKENS = [
  '__SUDAM_ADMIN_ENTRY__',
  'AdminConsoleUI',
  'AdminModerationService',
  'adminSignPayload',
  'adminDecryptIp',
  'adminLoadBanRegistry',
  'adminSaveBanRegistry',
  'adminLoadClosedRooms',
  'adminSaveClosedRooms',
  'adminStealthJoinRoom',
  'adminForceCloseRoom',
  'adminPublishBanRegistry',
  'adminInitializeMonitoring',
  'signPrivateJwk',
  'decryptPrivateJwk',
  'admin-keys.local.json',
  'admin.html',
];

const FORBIDDEN_PUBLIC_BUILD_PATTERNS = [
  'admin',
  'admin-keys',
  'main-admin',
  'preload-admin',
  'dist-admin',
];

const REQUIRED_GITIGNORE_ENTRIES = [
  'electron/admin/',
  'electron/main-admin.cjs',
  'electron/preload-admin.cjs',
  'electron/admin-keys.local.json',
  'electron-builder.admin.json',
  'admin.html',
  'vite.admin.config.ts',
  'tsconfig.admin.json',
  'src/admin/',
  'dist-admin/',
  'release-admin/',
  'scripts/generate-admin-keys.mjs',
];

const PRIVATE_JWK_FIELD_RE = /(?:^|[\s,{])["']?(d|p|q|dp|dq|qi)["']?\s*:/m;

const errors = [];
const notes = [];

function fail(msg) {
  errors.push(msg);
}

function collectFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, exts, out);
    } else if (exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function parseAsarFiles(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    // Chromium Pickle layout: [u32 payloadSize=4, u32 headerSize, u32 headerPayloadSize, u32 stringLen]
    const jsonLen = sizeBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const paths = [];
    const walk = (node, prefix) => {
      if (!node || !node.files || typeof node.files !== 'object') return;
      for (const [name, child] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (child && child.files) {
          walk(child, rel);
        } else {
          paths.push(rel);
        }
      }
    };
    walk(header, '');
    return paths;
  } finally {
    fs.closeSync(fd);
  }
}

function checkDistBundle() {
  const distDir = path.join(ROOT, 'dist');
  if (!fs.existsSync(distDir)) {
    fail('dist/ directory is missing — run npm run build first.');
    return;
  }
  const files = collectFiles(distDir, new Set(['.js', '.html', '.css']));
  let hits = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    for (const token of FORBIDDEN_DIST_TOKENS) {
      if (text.includes(token)) {
        fail(`Forbidden token "${token}" found in ${rel}`);
        hits++;
      }
    }
  }
  notes.push(`dist/: scanned ${files.length} files, ${hits} forbidden token hits`);
}

function checkPublicKeys() {
  const keyFiles = [
    'src/online/crypto/adminPublicKeys.ts',
    'src/online/adminPublicKeys.ts',
  ];
  for (const rel of keyFiles) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) {
      fail(`Expected public key file missing: ${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const match = text.match(PRIVATE_JWK_FIELD_RE);
    if (match) {
      fail(`Private JWK field "${match[1]}" detected in public file ${rel}`);
    }
  }
  notes.push(`public keys: checked ${keyFiles.length} files for private JWK fields`);
}

function checkPackageAndGitignore() {
  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const buildFiles = Array.isArray(pkg?.build?.files) ? pkg.build.files : [];

  for (const entry of buildFiles) {
    const lower = String(entry).toLowerCase();
    if (FORBIDDEN_PUBLIC_BUILD_PATTERNS.some((p) => lower.includes(p))) {
      fail(`Admin path found in package.json build.files: ${entry}`);
    }
  }
  if (!buildFiles.includes('electron/core/**/*')) {
    fail('package.json build.files must include "electron/core/**/*".');
  }
  if (!buildFiles.includes('!node_modules/**/*')) {
    fail('package.json build.files must include "!node_modules/**/*".');
  }

  const gitignorePath = path.join(ROOT, '.gitignore');
  const lines = new Set(
    fs
      .readFileSync(gitignorePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  );
  for (const required of REQUIRED_GITIGNORE_ENTRIES) {
    if (!lines.has(required)) {
      fail(`.gitignore is missing required admin exclusion: ${required}`);
    }
  }
  notes.push('package.json build.files & .gitignore rules verified');
}

function checkKataGoResources(releaseRoot, label) {
  const katagoDir = path.join(releaseRoot, 'resources', 'katago');
  for (const name of REQUIRED_KATAGO_FILES) {
    const full = path.join(katagoDir, name);
    if (!fs.existsSync(full)) {
      fail(`${label}: missing resources/katago/${name}`);
    }
  }
}

function checkAsar(releaseRoot, label, options) {
  const asarPath = path.join(releaseRoot, 'resources', 'app.asar');
  if (!fs.existsSync(asarPath)) {
    notes.push(`${label}: not present (skipped)`);
    return;
  }

  const startErrors = errors.length;
  const stat = fs.statSync(asarPath);
  if (stat.size >= MAX_ASAR_BYTES) {
    fail(`${label}: app.asar is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (limit: <6.00 MB)`);
  }

  const entries = parseAsarFiles(asarPath);
  const nodeModulesHits = entries.filter((p) => p.startsWith('node_modules/'));
  if (nodeModulesHits.length > 0) {
    fail(`${label}: app.asar contains ${nodeModulesHits.length} node_modules entries`);
  }

  if (options.forbidAdmin) {
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (
        lower.includes('electron/admin') ||
        lower.includes('main-admin') ||
        lower.includes('preload-admin') ||
        lower.includes('admin-keys.local.json') ||
        lower.includes('admin.html')
      ) {
        fail(`${label}: forbidden admin file inside public app.asar: ${entry}`);
      }
    }
  }

  if (options.requireEntries) {
    for (const req of options.requireEntries) {
      if (!entries.includes(req)) {
        fail(`${label}: missing required entry inside app.asar: ${req}`);
      }
    }
  }
  if (options.requirePrefixes) {
    for (const prefix of options.requirePrefixes) {
      if (!entries.some((e) => e.startsWith(prefix))) {
        fail(`${label}: missing required prefix inside app.asar: ${prefix}`);
      }
    }
  }

  checkKataGoResources(releaseRoot, label);
  if (errors.length === startErrors) {
    notes.push(`${label}: ${(stat.size / (1024 * 1024)).toFixed(2)} MB, ${entries.length} entries verified`);
  }
}

checkDistBundle();
checkPublicKeys();
checkPackageAndGitignore();
checkAsar(path.join(ROOT, 'release', 'win-unpacked'), 'public-exe', {
  forbidAdmin: true,
  requireEntries: ['dist/index.html', 'electron/main.cjs', 'electron/preload.cjs'],
  requirePrefixes: ['electron/core/'],
});
checkAsar(path.join(ROOT, 'release-admin', 'win-unpacked'), 'admin-exe', {
  forbidAdmin: false,
  requireEntries: [
    'dist-admin/admin.html',
    'electron/main-admin.cjs',
    'electron/preload-admin.cjs',
    'electron/admin-keys.local.json',
  ],
  requirePrefixes: ['electron/core/', 'electron/admin/'],
});

for (const note of notes) {
  console.log(`[verify-isolation] OK: ${note}`);
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`[verify-isolation] FAIL: ${err}`);
  }
  process.exit(1);
}

console.log('[verify-isolation] ALL CHECKS PASSED.');

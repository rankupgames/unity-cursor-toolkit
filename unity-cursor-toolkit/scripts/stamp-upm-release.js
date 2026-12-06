/** Stamp both UPM manifests for an exact Extension Build release candidate. */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '../..');
const packageName = 'com.rankupgames.unity-cursor-toolkit';
const canonical = path.join(root, 'Packages', packageName, 'package.json');
const sample = path.join(root, 'CursorUnityTool', 'Packages', packageName, 'package.json');
const runNumber = process.argv[2];
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

if (process.argv.length !== 3 || !/^[1-9]\d*$/.test(runNumber) || !Number.isSafeInteger(Number(runNumber))) {
	throw new Error('Pass the positive Extension Build run number.');
}

const manifestText = fs.readFileSync(canonical, 'utf8');
if (fs.readFileSync(sample, 'utf8') !== manifestText) {
	throw new Error('The canonical and sample UPM manifests must match before stamping.');
}
const manifest = JSON.parse(manifestText);
const version = typeof manifest.version === 'string' ? versionPattern.exec(manifest.version) : null;
if (manifest.name !== packageName || version == null || !Number.isSafeInteger(Number(version[3])) || Number(runNumber) <= Number(version[3])) {
	throw new Error('The release must advance the patch version of the Toolkit UPM package.');
}

manifest.version = [version[1], version[2], runNumber].join('.');
const stamped = JSON.stringify(manifest, null, 2) + '\n';
fs.writeFileSync(canonical, stamped);
fs.writeFileSync(sample, stamped);
console.log('upm_version=' + manifest.version);
console.log('upm_sha256=' + createHash('sha256').update(stamped).digest('hex'));

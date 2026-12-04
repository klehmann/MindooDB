#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const readline = require('readline');

// Resolve paths
const projectDir = process.cwd();
const mindoodbDir = path.dirname(__dirname); // node_modules/mindoodb

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim().toLowerCase());
    });
  });
}

function copyFileWithPrompt(src, dest, description) {
  if (fs.existsSync(dest)) {
    console.log(`  [exists] ${path.relative(projectDir, dest)} (skipped)`);
    return false;
  }
  const destDir = path.dirname(dest);
  if (!destDir) return false;
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`  [created] ${path.relative(projectDir, dest)}`);
  return true;
}

async function main() {
  console.log('');
  console.log('MindooDB - React Native Setup');
  console.log('=============================');
  console.log('');

  // Verify we're in a project directory
  const projectPkgPath = path.join(projectDir, 'package.json');
  if (!fs.existsSync(projectPkgPath)) {
    console.error('Error: No package.json found in current directory.');
    console.error('Run this command from your React Native project root.');
    process.exit(1);
  }

  const projectPkg = JSON.parse(fs.readFileSync(projectPkgPath, 'utf8'));

  // ── Step 1: Copy patches ──────────────────────────────────────────────
  console.log('Step 1: Copying patches...');
  const patchesDir = path.join(mindoodbDir, 'patches');
  const destPatchesDir = path.join(projectDir, 'patches');

  if (fs.existsSync(patchesDir)) {
    fs.mkdirSync(destPatchesDir, { recursive: true });
    const patchFiles = fs.readdirSync(patchesDir).filter(f => f.endsWith('.patch') || f.endsWith('.md'));
    for (const file of patchFiles) {
      copyFileWithPrompt(
        path.join(patchesDir, file),
        path.join(destPatchesDir, file),
        file
      );
    }
  } else {
    console.log('  Warning: patches directory not found in mindoodb package.');
    console.log('  You may need to copy patches manually from the mindoodb repository.');
  }
  console.log('');

  // ── Step 2: Install patch-package ─────────────────────────────────────
  console.log('Step 2: Checking patch-package...');
  const hasPatchPackage = !!(projectPkg.devDependencies?.['patch-package'] || projectPkg.dependencies?.['patch-package']);
  if (!hasPatchPackage) {
    const answer = await ask('  Install patch-package as a devDependency? (Y/n) ');
    if (answer !== 'n') {
      console.log('  Installing patch-package...');
      try {
        execSync('npm install --save-dev patch-package', { cwd: projectDir, stdio: 'inherit' });
      } catch (e) {
        console.error('  Failed to install patch-package. Please install it manually:');
        console.error('    npm install --save-dev patch-package');
      }
    }
  } else {
    console.log('  patch-package already installed.');
  }
  console.log('');

  // ── Step 3: Add postinstall script ────────────────────────────────────
  console.log('Step 3: Checking postinstall script...');
  // Re-read package.json in case npm install changed it
  const updatedPkg = JSON.parse(fs.readFileSync(projectPkgPath, 'utf8'));
  if (!updatedPkg.scripts) updatedPkg.scripts = {};
  if (!updatedPkg.scripts.postinstall) {
    updatedPkg.scripts.postinstall = 'patch-package';
    fs.writeFileSync(projectPkgPath, JSON.stringify(updatedPkg, null, 2) + '\n');
    console.log('  Added "postinstall": "patch-package" to package.json');
  } else if (!updatedPkg.scripts.postinstall.includes('patch-package')) {
    console.log(`  Warning: postinstall script exists but does not include patch-package:`);
    console.log(`    "${updatedPkg.scripts.postinstall}"`);
    console.log('  Please add "patch-package" to your postinstall script manually.');
  } else {
    console.log('  postinstall script already configured.');
  }
  console.log('');

  // ── Step 4: Install dependencies ──────────────────────────────────────
  console.log('Step 4: Required dependencies...');
  const requiredDeps = [
    'react-native-automerge-generated',
    'react-native-quick-crypto',
    'react-native-nitro-modules',
    'expo-standard-web-crypto',
    'expo-crypto',
    'text-encoding',
    'react-native-url-polyfill',
    'punycode',
    'node-forge',
    'tweetnacl',
    '@babel/runtime',
  ];

  const missingDeps = requiredDeps.filter(dep => {
    return !updatedPkg.dependencies?.[dep] && !updatedPkg.devDependencies?.[dep];
  });

  if (missingDeps.length > 0) {
    console.log('  The following dependencies are required but not installed:');
    for (const dep of missingDeps) {
      console.log(`    - ${dep}`);
    }
    console.log('');
    const answer = await ask('  Install these dependencies? (Y/n) ');
    if (answer !== 'n') {
      console.log('  Installing...');
      try {
        execSync(`npm install ${missingDeps.join(' ')}`, { cwd: projectDir, stdio: 'inherit' });
      } catch (e) {
        console.error('  Some dependencies failed to install. Please install them manually:');
        console.error(`    npm install ${missingDeps.join(' ')}`);
      }
    }
  } else {
    console.log('  All required dependencies already installed.');
  }
  console.log('');

  // ── Step 5: Copy template files ───────────────────────────────────────
  console.log('Step 5: Copying starter files...');
  const templatesDir = path.join(mindoodbDir, 'templates', 'reactnative');
  if (fs.existsSync(templatesDir)) {
    copyFileWithPrompt(
      path.join(templatesDir, 'mindoodb-polyfills.js'),
      path.join(projectDir, 'mindoodb-polyfills.js'),
      'polyfills file'
    );
  } else {
    console.log('  Warning: templates directory not found in mindoodb package.');
  }
  console.log('');

  // ── Step 6: Check app.json ────────────────────────────────────────────
  console.log('Step 6: Checking app.json...');
  const appJsonPath = path.join(projectDir, 'app.json');
  if (fs.existsSync(appJsonPath)) {
    try {
      const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      const iosEngine = appJson?.expo?.ios?.jsEngine;
      if (iosEngine === 'jsc') {
        console.log('  ios.jsEngine is set to "jsc".');
        console.log('  This is supported, and the bundled react-native patch addresses JSC ArrayBuffer issues.');
      } else {
        console.log('  Hermes (default) is recommended and works with native Automerge.');
      }
    } catch (e) {
      console.log('  Could not parse app.json. Ensure your Expo app config is valid.');
    }
  } else {
    console.log('  No app.json found. If using Expo, this is expected only in unusual project layouts.');
  }
  console.log('');

  // ── Step 7: Print Metro config snippet ────────────────────────────────
  console.log('Step 7: Metro configuration');
  console.log('');
  console.log('  Add the following to your metro.config.js:');
  console.log('');
  console.log('  ──────────────────────────────────────────────────');
  const snippetPath = path.join(templatesDir, 'metro.config.snippet.js');
  if (fs.existsSync(snippetPath)) {
    const snippet = fs.readFileSync(snippetPath, 'utf8');
    for (const line of snippet.split('\n')) {
      console.log(`  ${line}`);
    }
  } else {
    console.log('  // See docs/reactnative.md for Metro configuration');
  }
  console.log('  ──────────────────────────────────────────────────');
  console.log('');

  // ── Summary ───────────────────────────────────────────────────────────
  console.log('');
  console.log('Setup complete! Next steps:');
  console.log('');
  console.log('  1. Add `import "./mindoodb-polyfills";` at the very top of your entry point (index.js)');
  console.log('  2. Update your metro.config.js with the snippet above');
  console.log('  3. Initialize native Automerge in your entry point:');
  console.log('       import { UseApi } from "@automerge/automerge/slim";');
  console.log('       import { nativeApi } from "react-native-automerge-generated";');
  console.log('       UseApi(nativeApi);');
  console.log('  4. Run `npx patch-package` to apply the patches');
  console.log('  5. Rebuild your native app (expo prebuild --clean && expo run:ios)');
  console.log('');
  console.log('  For a complete working example, see the template files:');
  console.log(`    ${path.relative(projectDir, path.join(mindoodbDir, 'templates', 'reactnative'))}/`);
  console.log('');
  console.log('  Full documentation:');
  console.log(`    ${path.relative(projectDir, path.join(mindoodbDir, 'docs', 'reactnative.md'))}`);
  console.log('');
}

main().catch(err => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});

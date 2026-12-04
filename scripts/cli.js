#!/usr/bin/env node
'use strict';

const command = process.argv[2];

switch (command) {
  case 'setup-react-native':
    require('./setup-react-native.js');
    break;
  default:
    console.log('MindooDB CLI');
    console.log('');
    console.log('Usage:');
    console.log('  npx mindoodb setup-react-native   Set up MindooDB for React Native / Expo');
    console.log('');
    if (command) {
      console.error(`Unknown command: ${command}`);
      process.exit(1);
    }
    break;
}

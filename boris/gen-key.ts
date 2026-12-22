// Prints a new session signing key for boris/.env. See AUTH.md.
import { generateKeyPair, exportPKCS8 } from 'jose';
import { pemBody } from './signing-key.js';

const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
console.log(`BORIS_SIGNING_KEY=${pemBody(await exportPKCS8(privateKey))}`);

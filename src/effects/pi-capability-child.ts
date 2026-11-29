import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { probePiCapability } from '../pi/compat';

// The SDK entry re-exports this metadata. Load its source to avoid evaluating
// the full SDK while keeping Pi's PI_PACKAGE_DIR behavior.
const { VERSION, getPackageDir } = await import(pathToFileURL(join(process.argv[2]!, 'dist/config.js')).href);
const capability = await probePiCapability(VERSION, getPackageDir());
process.stdout.write(`${JSON.stringify({ version: VERSION, state: capability.state,
  ...(capability.state === 'unavailable' ? { code: capability.code } : {}) })}\n`);

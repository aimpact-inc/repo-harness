import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

/** The root of the running package: the default source of the installer and the runtime update. */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

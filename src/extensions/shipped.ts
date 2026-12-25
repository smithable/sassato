import { fileURLToPath } from 'node:url';

/** A program in the package's extensions folder, with Node to run it. */
export const shipped = (file: string): string[] => [process.execPath, fileURLToPath(new URL(`../../extensions/${file}`, import.meta.url))];

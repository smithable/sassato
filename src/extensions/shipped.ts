import { fileURLToPath } from 'node:url';

/** A file in the package's extensions folder. */
export const shippedFile = (file: string): string => fileURLToPath(new URL(`../../extensions/${file}`, import.meta.url));
/** A program there, with Node to run it. */
export const shipped = (file: string): string[] => [process.execPath, shippedFile(file)];

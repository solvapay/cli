import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * The package's root: the directory that holds `package.json` and `data/`.
 *
 * Layout at runtime: `dist/util/assets.js` has it two levels up. Same
 * relative math works from `src/util/assets.ts` during tests. A single-file
 * build has no files beside it, so it unpacks them somewhere and names that
 * directory in `OPPER_PACKAGE_ROOT`.
 */
export function packageRoot(): string {
  if (process.env.OPPER_PACKAGE_ROOT) return process.env.OPPER_PACKAGE_ROOT;
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..");
}

/** Resolves a path inside the bundled `data/` directory. */
export function assetPath(name: string): string {
  return join(packageRoot(), "data", name);
}

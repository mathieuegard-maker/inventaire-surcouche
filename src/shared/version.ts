// src/shared/version.ts
// Source de vérité unique du numéro de version applicatif (toujours aligné avec `package.json`).
// PROD (`main`) : SemVer `X.Y.Z` (ex. `1.2.0`, `1.2.1`, `1.3.0`).
// DEV (`dev`) : pré-version `X.Y.Z-dev.N` (ex. `1.3.0-dev.1`, `1.3.0-dev.2`) consolidée en `X.Y.Z` au passage en PROD.

export const APP_VERSION = '1.10.1-dev.2';
export const APP_VERSION_LABEL = `v${APP_VERSION}`;

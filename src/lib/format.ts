/** 1536 → '1.5 GB', 512 → '512 MB' (input in MiB). */
export const gib = (mib: number) => (mib >= 1024 ? `${(mib / 1024).toFixed(mib >= 10240 ? 0 : 1)} GB` : `${Math.round(mib)} MB`);

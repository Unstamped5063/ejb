// GitHub hard limits: 100 MiB single file, 1 GiB GitHub Pages site.
// We enforce much tighter practical limits so mobile cellular loading stays snappy.
export const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const GITHUB_MAX_SITE_BYTES = 1024 * 1024 * 1024;

export const HARD_MAX_SINGLE_ENC_BYTES = 25 * 1024 * 1024; // 25 MiB per encrypted asset
export const SOFT_WARN_SINGLE_ENC_BYTES = 10 * 1024 * 1024; // 10 MiB warning threshold
export const HARD_MAX_TOTAL_ENC_BYTES = 150 * 1024 * 1024; // 150 MiB total encrypted payload
export const SOFT_WARN_TOTAL_ENC_BYTES = 50 * 1024 * 1024; // 50 MiB warning threshold

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Evaluates all generated encrypted files against single-file and total-site
 * GitHub Pages storage budgets.
 */
export function evaluateStorageBudget(records, {
  maxFileBytes = HARD_MAX_SINGLE_ENC_BYTES,
  maxTotalBytes = HARD_MAX_TOTAL_ENC_BYTES,
} = {}) {
  const effectiveMaxFile = Math.min(maxFileBytes, GITHUB_MAX_FILE_BYTES - 1024 * 1024);
  const effectiveMaxTotal = Math.min(maxTotalBytes, GITHUB_MAX_SITE_BYTES);

  let totalRawBytes = 0;
  let totalEncryptedBytes = 0;
  let largestFile = null;
  const warnings = [];
  const errors = [];

  for (const rec of records) {
    totalRawBytes += rec.rawBytes || 0;
    totalEncryptedBytes += rec.encryptedBytes;

    if (!largestFile || rec.encryptedBytes > largestFile.encryptedBytes) {
      largestFile = rec;
    }

    if (rec.encryptedBytes > effectiveMaxFile) {
      errors.push(
        `Encrypted file ${rec.outputName} (${formatBytes(rec.encryptedBytes)}) exceeds max file budget (${formatBytes(effectiveMaxFile)}).`
      );
    } else if (rec.encryptedBytes > SOFT_WARN_SINGLE_ENC_BYTES) {
      warnings.push(
        `Encrypted file ${rec.outputName} (${formatBytes(rec.encryptedBytes)}) is over ${formatBytes(SOFT_WARN_SINGLE_ENC_BYTES)}; consider trimming clip length.`
      );
    }
  }

  if (totalEncryptedBytes > effectiveMaxTotal) {
    errors.push(
      `Total encrypted payload (${formatBytes(totalEncryptedBytes)}) exceeds total budget (${formatBytes(effectiveMaxTotal)}).`
    );
  } else if (totalEncryptedBytes > SOFT_WARN_TOTAL_ENC_BYTES) {
    warnings.push(
      `Total encrypted payload (${formatBytes(totalEncryptedBytes)}) exceeds soft target (${formatBytes(SOFT_WARN_TOTAL_ENC_BYTES)}).`
    );
  }

  const savingsPct = totalRawBytes > 0
    ? Number((((totalRawBytes - totalEncryptedBytes) / totalRawBytes) * 100).toFixed(1))
    : 0;

  return {
    ok: errors.length === 0,
    totalRawBytes,
    totalEncryptedBytes,
    savingsPct,
    largestFile,
    pctOfGithubSiteLimit: Number(((totalEncryptedBytes / GITHUB_MAX_SITE_BYTES) * 100).toFixed(2)),
    warnings,
    errors,
  };
}

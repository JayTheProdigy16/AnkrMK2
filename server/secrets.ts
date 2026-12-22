// ───────── secrets ─────────

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,})\b/, 'an API token'],
  [/\b(password|passwd|passphrase|pwd)\b\s*(is|[:=])\s*\S+/i, 'a password'],
  [/\b(sshpass\s+-p\s*\S+|SSHPASS=\S+)/, 'a password'],
];

/** What kind of secret the text seems to contain, if any. */
export function findSecret(text: string): string | null {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(text)) return what;
  return null;
}

/** Blank out secrets in text that is stored (summaries), keeping the rest readable. */
export function redactSecrets(text: string) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,})\b/g, '[token redacted]')
    .replace(/\b(password|passwd|passphrase|pwd|pass)\b(\s*(?:is|[:=])?\s*)(\S+)/gi, (m, k, sep, v) => (/^(the|a|an|to|it|this|that|on|in|for|of|and|or)$/i.test(v) ? m : `${k}${sep}[redacted]`))
    .replace(/(sshpass\s+-p\s*)(\S+)/g, '$1[redacted]')
    .replace(/(SSHPASS=)(\S+)/g, '$1[redacted]');
}

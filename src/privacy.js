// Deterministic rule-based redaction (zero variance, unit-testable; never delegated to an LLM).
export function redactSensitiveText(text) {
  if (!text) return ''
  // Plain log lines without relevant markers avoid expensive scans.
  if (!/[@:=]|sk-|ghp_|AKIA|Bearer|\d{11}/i.test(text)) return String(text)
  return String(text)
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|passwd)["']?\s*[:=]\s*)["']?[^,\s;"']{6,}["']?/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .replace(/(?<!\d)\d{13,19}(?!\d)/g, '[REDACTED_ID]')
}

export function redact(value) {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]))
  }
  return value
}

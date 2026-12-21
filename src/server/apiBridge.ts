/** Optional client for the POORIA Language API (pooria-ecosystem/api).
 * Requests are only sent when the user explicitly configures api.baseUrl.
 * API columns are UTF-8 byte offsets; the LSP uses negotiated UTF-16 positions.
 */
export type ApiRecord = Record<string, unknown>;
export class PooriaApiBridge {
  constructor(private readonly baseUrl: string, private readonly timeoutMs = 1800) {}

  async post(endpoint: string, body: ApiRecord): Promise<ApiRecord | ApiRecord[] | null> {
    if (!this.baseUrl) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(new URL(endpoint, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`), {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body), signal: controller.signal,
      });
      if (!response.ok) return null;
      const envelope: unknown = await response.json();
      if (!isRecord(envelope) || envelope.ok !== true) return null;
      const data = envelope.data;
      return isRecord(data) || Array.isArray(data) ? data as ApiRecord | ApiRecord[] : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
  }
}
export function isRecord(value: unknown): value is ApiRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function apiString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}
export function apiNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
/** Convert UTF-16 LSP column to the API's UTF-8 byte column. */
export function utf8Column(line: string, utf16Column: number): number {
  return Buffer.byteLength(line.slice(0, Math.max(0, utf16Column)), 'utf8');
}
/** Convert UTF-8 byte column to a safe UTF-16 column (never split a code point). */
export function utf16Column(line: string, byteColumn: number): number {
  let bytes = 0, units = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > byteColumn) break;
    bytes += n; units += ch.length;
  }
  return units;
}

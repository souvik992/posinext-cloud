/**
 * Reads an email (RFC 5322 / MIME) as the support mailbox receives it: who sent it, the subject, its ids and the text
 * a person wrote. Enough for support tickets (src/support.ts), not a full MIME library: the first text/plain part
 * (else the first text/html, with its tags taken out), base64 and quoted-printable, RFC 2047 words in headers, and the
 * usual charsets. Attachments are left out.
 */

export interface ParsedMail {
  from: { name: string; address: string } | null;
  subject: string;
  messageId: string;
  inReplyTo: string;
  /** Auto-Submitted, Precedence: bulk/junk/list, or a mailer-daemon sender: never answered automatically. */
  automatic: boolean;
  text: string;
}

const decoder = (charset: string) => {
  const c = charset.trim().toLowerCase().replace(/^"|"$/g, '') || 'utf-8';
  try { return new TextDecoder(c === 'us-ascii' || c === 'ascii' ? 'utf-8' : c); } catch { return new TextDecoder('utf-8'); }
};

/** Quoted-printable to bytes (soft line breaks removed). */
function qpBytes(s: string, header = false): Buffer {
  const src = header ? s.replace(/_/g, ' ') : s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) { out.push(parseInt(src.slice(i + 1, i + 3), 16)); i += 2; }
    else { const b = Buffer.from(ch, 'utf8'); for (const x of b) out.push(x); }
  }
  return Buffer.from(out);
}

/** "=?utf-8?B?...?=" words in a header. */
export function decodeWords(v: string): string {
  return v.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=(\s+(?==\?))?/g, (_m, cs: string, enc: string, data: string) => {
    const bytes = enc.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : qpBytes(data, true);
    return decoder(cs.split('*')[0]!).decode(bytes);
  });
}

/** Headers (folded lines joined, names lower case; the first of each name wins) and the body. */
function split(raw: string): { headers: Map<string, string>; body: string } {
  const at = raw.search(/\r?\n\r?\n/);
  const head = at < 0 ? raw : raw.slice(0, at);
  const body = at < 0 ? '' : raw.slice(at).replace(/^\r?\n\r?\n/, '');
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const c = line.indexOf(':');
    if (c <= 0) continue;
    const k = line.slice(0, c).trim().toLowerCase();
    if (!headers.has(k)) headers.set(k, line.slice(c + 1).trim());
  }
  return { headers, body };
}

/** A header value's parameter, e.g. boundary or charset. */
const param = (v: string, name: string) => new RegExp(`;\\s*${name}\\*?=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(v)?.[2] ?? new RegExp(`;\\s*${name}\\*?=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(v)?.[1] ?? '';

function decodeBody(body: string, headers: Map<string, string>): string {
  const cte = (headers.get('content-transfer-encoding') ?? '').toLowerCase();
  const cs = param(headers.get('content-type') ?? '', 'charset') || 'utf-8';
  const bytes = cte === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : cte === 'quoted-printable' ? qpBytes(body) : Buffer.from(body, 'latin1');
  return decoder(cs).decode(bytes); // 7bit/8bit: the raw bytes (read as latin1) in the part's charset
}

const htmlText = (html: string) => html
  .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** The first part of this type in the message, searched depth first. */
function findPart(body: string, headers: Map<string, string>, want: 'text/plain' | 'text/html', depth = 0): string | null {
  const ct = (headers.get('content-type') ?? 'text/plain').toLowerCase();
  const disposition = (headers.get('content-disposition') ?? '').toLowerCase();
  if (ct.startsWith('multipart/') && depth < 8) {
    const boundary = param(headers.get('content-type') ?? '', 'boundary');
    if (!boundary) return null;
    const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*\\r?\\n?`));
    for (const p of parts) {
      if (!p.trim()) continue;
      const s = split(p);
      const found = findPart(s.body, s.headers, want, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (disposition.startsWith('attachment')) return null;
  if (ct.startsWith(want)) return decodeBody(body, headers);
  return null;
}

/** What the person wrote: the earlier messages quoted below a reply are cut off. */
export function withoutQuote(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    const outlookHeader = /^From: .+$/.test(t) && out.length > 0 && out.at(-1)!.trim() === ''; // Outlook: a blank line, then "From: …"
    if (/^On .{4,200}wrote:$/.test(t) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(t) || /^-{5,} ?Forwarded message/i.test(t) || outlookHeader || /^_{10,}$/.test(t)) break;
    if (t.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** "Asha Rao <asha@x.in>", "asha@x.in" or "<asha@x.in>". */
export function address(v: string): { name: string; address: string } | null {
  const d = decodeWords(v).trim();
  const m = /^(.*?)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(d) ?? /^()([^\s<>]+@[^\s<>]+)$/.exec(d);
  if (!m) return null;
  return { name: m[1]!.trim().replace(/^"|"$/g, '').trim(), address: m[2]!.toLowerCase() };
}

export function parseMail(raw: Buffer | string): ParsedMail {
  const { headers, body } = split(typeof raw === 'string' ? raw : raw.toString('latin1'));
  const from = address(headers.get('from') ?? '');
  const plain = findPart(body, headers, 'text/plain');
  const html = plain === null ? findPart(body, headers, 'text/html') : null;
  const text = withoutQuote(plain ?? (html !== null ? htmlText(html) : '')).slice(0, 5000);
  const auto = (headers.get('auto-submitted') ?? 'no').toLowerCase();
  const precedence = (headers.get('precedence') ?? '').toLowerCase();
  const automatic = (auto !== '' && auto !== 'no') || ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence) || headers.has('list-id')
    || /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(from?.address ?? '');
  return {
    from,
    subject: decodeWords(headers.get('subject') ?? '').replace(/\s+/g, ' ').trim(),
    messageId: (headers.get('message-id') ?? '').trim(),
    inReplyTo: (headers.get('in-reply-to') ?? '').trim(),
    automatic,
    text,
  };
}

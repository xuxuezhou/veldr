// Isolated read-only document extractor for desktop `read_browser` (PLAN.md §9.3).
//
// Security invariants:
//   - Operates ONLY on WebContentsViews owned/tracked by BrowserHost.
//   - Refuses Hub origins and non-http(s) URLs (`safeWebUrl`).
//   - Executes a fixed, constant, read-only script inside an isolated world
//     (`executeJavaScriptInIsolatedWorld`, non-zero world ID; or isolated CDP
//     world fallback — NEVER main world 0).
//   - Strictly excludes:
//       * all form/input/textarea/select values (`value`, `checked`, password
//         fields, hidden inputs, selected options);
//       * hidden DOM content (`display: none`, `visibility: hidden`,
//         `visibility: collapse`, `aria-hidden="true"`, `[hidden]`, `[inert]`,
//         `script`/`style`/`noscript`/`template`);
//       * cookies, `localStorage`, `sessionStorage`, auth headers, bearer/API
//         tokens, URL credentials, and sensitive query parameters.
//   - Bounded output size and bounded execution timeout.
import type { BrowserWebContentsLike, TrackedBrowserViewHandle, TrackedBrowserViewSummary } from './browserHost';
import { safeWebUrl } from './policy';

/** Non-zero isolated world ID dedicated to read-only browser extraction. */
export const EXTRACTOR_ISOLATED_WORLD_ID = 9471;
export const MAX_EXTRACTED_TEXT_BYTES = 64 * 1024;
export const MAX_EXTRACTED_HEADINGS = 100;
export const MAX_EXTRACTED_LINKS = 200;
export const MAX_EXTRACTED_ELEMENTS = 200;
export const MAX_EXTRACTED_TITLE_CHARS = 256;
export const MAX_EXTRACTED_LABEL_CHARS = 256;
export const DEFAULT_EXTRACT_TIMEOUT_MS = 5_000;
export const MAX_EXTRACT_TIMEOUT_MS = 15_000;

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'authorization',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'session',
  'session_id',
  'sid',
  'code',
  'jwt',
  'csrf',
  'cookie',
  'oauth_token',
  'signature',
  'sig',
  'x-amz-security-token',
  'x-amz-signature',
]);

const AUTH_OR_SECRET_RE =
  /(?:(?:^|\b)(?:authorization\s*:\s*[^\n]+|cookie\s*:\s*[^\n]+|set-cookie\s*:\s*[^\n]+|x-csrf-token\s*:\s*[^\n]+|bearer\s+[A-Za-z0-9._~+/=-]{16,}|basic\s+[A-Za-z0-9+/=]{12,})|\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/gi;

export interface ExtractedLink {
  text: string;
  href: string;
}

export interface ExtractedElementDescriptor {
  tag: string;
  role?: string;
  name?: string;
  type?: string;
  href?: string;
  disabled?: boolean;
}

export interface DesktopBrowserViewInfo {
  viewId: string;
  url: string;
  title: string;
}

export type DesktopReadCode = 'unavailable' | 'unsupported' | 'not_found' | 'invalid_url' | 'timeout' | 'extract_failed';

export interface DesktopBrowserReadResult {
  status: 'ok' | 'unavailable';
  code?: DesktopReadCode;
  message?: string;
  viewId?: string;
  url?: string;
  title?: string;
  text?: string;
  headings?: string[];
  links?: ExtractedLink[];
  elements?: ExtractedElementDescriptor[];
  truncated?: boolean;
}

export interface BrowserExtractorHostLike {
  listViews(): TrackedBrowserViewSummary[];
  getTrackedView(viewId: string): TrackedBrowserViewHandle | undefined;
}

export interface BrowserExtractorOptions {
  host: BrowserExtractorHostLike;
  /** The desktop app's Hub origin (refused as a readable destination). */
  origin: string;
  timeoutMs?: number;
}

/** Validates an http(s) URL against `safeWebUrl(raw, origin)` and strips
 * sensitive query parameters. Returns empty string if refused. */
export function sanitizeExtractedUrl(raw: string, origin: string): string {
  if (typeof raw !== 'string' || !safeWebUrl(raw, origin)) return '';
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return '';
  }
}

/** Host-side defense-in-depth text sanitizer: strips any residual HTML/form/hidden
 * markup, scrubs auth headers/cookies/tokens, and clamps to maxBytes UTF-8. */
export function sanitizeExtractedText(raw: string, maxBytes = MAX_EXTRACTED_TEXT_BYTES): { text: string; truncated: boolean } {
  let s = String(raw ?? '')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+(?:\bhidden\b|aria-hidden\s*=\s*["']true["']|display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/[^>]+>/gi, '')
    .replace(/<input\b[^>]*\/?>/gi, '')
    .replace(/<(textarea|select)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(AUTH_OR_SECRET_RE, '[redacted]')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let truncated = false;
  if (Buffer.byteLength(s, 'utf8') > maxBytes) {
    let end = maxBytes;
    const buf = Buffer.from(s, 'utf8');
    // Avoid splitting a multi-byte UTF-8 sequence.
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    s = buf.subarray(0, end).toString('utf8');
    truncated = true;
  }
  return { text: s, truncated };
}

/** Fixed, read-only extraction script evaluated ONLY inside an isolated world.
 * Never interpolates external inputs; never reads cookies, web storage,
 * form values, checked states, password fields, hidden inputs, or hidden DOM. */
export const READ_BROWSER_EXTRACTOR_SCRIPT = `(() => {
  'use strict';
  const MAX_TEXT = ${MAX_EXTRACTED_TEXT_BYTES};
  const MAX_HEADINGS = ${MAX_EXTRACTED_HEADINGS};
  const MAX_LINKS = ${MAX_EXTRACTED_LINKS};
  const MAX_ELEMENTS = ${MAX_EXTRACTED_ELEMENTS};
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE',
    'OBJECT', 'EMBED', 'IFRAME', 'PORTAL', 'SVG', 'CANVAS',
  ]);
  const FORM_VALUE_TAGS = new Set([
    'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'OUTPUT',
  ]);
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'TR', 'DT', 'DD', 'PRE', 'BLOCKQUOTE', 'BR',
  ]);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'searchbox', 'slider',
  ]);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  const hiddenCache = new WeakMap();
  const isElementHidden = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (hiddenCache.has(el)) return hiddenCache.get(el);
    let hidden = false;
    const tag = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) {
      hidden = true;
    } else if (el.hasAttribute && (el.hasAttribute('hidden') || el.hasAttribute('inert'))) {
      hidden = true;
    } else if (el.getAttribute && String(el.getAttribute('aria-hidden') || '').toLowerCase() === 'true') {
      hidden = true;
    } else if (tag === 'DIALOG' && !el.open && !(el.hasAttribute && el.hasAttribute('open'))) {
      hidden = true;
    } else if (tag === 'INPUT') {
      const t = String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
      if (t === 'hidden' || t === 'password') hidden = true;
    }
    if (!hidden && el.style) {
      const d = String(el.style.display || '').toLowerCase();
      const v = String(el.style.visibility || '').toLowerCase();
      if (d === 'none' || v === 'hidden' || v === 'collapse') hidden = true;
    }
    if (!hidden && typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs) {
          const d = String(cs.display || '').toLowerCase();
          const v = String(cs.visibility || '').toLowerCase();
          if (d === 'none' || v === 'hidden' || v === 'collapse') hidden = true;
        }
      } catch {
        // ignore style computation failures on detached nodes
      }
    }
    if (!hidden && el.parentElement) {
      hidden = isElementHidden(el.parentElement);
    }
    hiddenCache.set(el, hidden);
    return hidden;
  };

  const visibleTextOf = (node, cap) => {
    const parts = [];
    let len = 0;
    const walk = (n) => {
      if (!n || len >= cap) return;
      if (n.nodeType === 3) {
        const raw = String(n.nodeValue || '').replace(/\\s+/g, ' ');
        if (raw.trim()) {
          parts.push(raw);
          len += raw.length;
        }
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = String(n.tagName || '').toUpperCase();
      if (FORM_VALUE_TAGS.has(tag) || isElementHidden(n)) return;
      const children = n.childNodes || [];
      for (let i = 0; i < children.length && len < cap; i++) walk(children[i]);
    };
    walk(node);
    return parts.join(' ').replace(/\\s+/g, ' ').trim();
  };

  const labelForFormControl = (el) => {
    const aria = el.getAttribute ? el.getAttribute('aria-label') : '';
    if (aria && String(aria).trim()) return String(aria).trim();
    const id = el.getAttribute ? el.getAttribute('id') : '';
    if (id && typeof document !== 'undefined' && document.querySelector) {
      try {
        const labels = document.querySelectorAll ? document.querySelectorAll('label') : [];
        for (let i = 0; i < labels.length; i++) {
          const lb = labels[i];
          if (lb && lb.getAttribute && lb.getAttribute('for') === id && !isElementHidden(lb)) {
            const t = visibleTextOf(lb, 256);
            if (t) return t;
          }
        }
      } catch {
        // ignore
      }
    }
    let p = el.parentElement;
    while (p) {
      if (String(p.tagName || '').toUpperCase() === 'LABEL' && !isElementHidden(p)) {
        const t = visibleTextOf(p, 256);
        if (t) return t;
        break;
      }
      p = p.parentElement;
    }
    const title = el.getAttribute ? el.getAttribute('title') : '';
    if (title && String(title).trim()) return String(title).trim();
    const nameAttr = el.getAttribute ? el.getAttribute('name') : '';
    if (nameAttr && String(nameAttr).trim()) return String(nameAttr).trim();
    return '';
  };

  const textChunks = [];
  let textLen = 0;
  let truncated = false;
  const headings = [];
  const links = [];
  const elements = [];

  const pushText = (chunk) => {
    if (!chunk) return;
    if (textLen >= MAX_TEXT) {
      truncated = true;
      return;
    }
    const remaining = MAX_TEXT - textLen;
    if (chunk.length > remaining) {
      textChunks.push(chunk.slice(0, remaining));
      textLen = MAX_TEXT;
      truncated = true;
      return;
    }
    textChunks.push(chunk);
    textLen += chunk.length;
  };

  const root = (typeof document !== 'undefined' && (document.body || document.documentElement)) || null;
  const walkAll = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const s = String(node.nodeValue || '').replace(/\\s+/g, ' ');
      if (s.trim()) pushText(s);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (isElementHidden(node)) return;

    // Collect interactive element descriptors WITHOUT ever touching form values/checked/passwords.
    const role = node.getAttribute ? String(node.getAttribute('role') || '').toLowerCase() : '';
    const isInteractive =
      INTERACTIVE_TAGS.has(tag) ||
      INTERACTIVE_ROLES.has(role) ||
      (node.hasAttribute && node.hasAttribute('tabindex') && Number(node.getAttribute('tabindex')) >= 0);

    if (isInteractive && elements.length < MAX_ELEMENTS) {
      const inputType = tag === 'INPUT' ? String((node.getAttribute && node.getAttribute('type')) || 'text').toLowerCase() : '';
      if (!(tag === 'INPUT' && (inputType === 'password' || inputType === 'hidden'))) {
        const desc = { tag: tag.toLowerCase() };
        if (role) desc.role = role.slice(0, 64);
        if (tag === 'INPUT' || tag === 'BUTTON') {
          const tAttr = (node.getAttribute && node.getAttribute('type')) || (tag === 'INPUT' ? 'text' : '');
          if (tAttr) desc.type = String(tAttr).toLowerCase().slice(0, 32);
        }
        const label = FORM_VALUE_TAGS.has(tag)
          ? labelForFormControl(node)
          : String((node.getAttribute && node.getAttribute('aria-label')) || visibleTextOf(node, 256) || '').trim();
        if (label) desc.name = label.slice(0, 256);
        if (tag === 'A' && node.getAttribute) {
          const rawHref = node.href || node.getAttribute('href') || '';
          if (typeof rawHref === 'string' && /^https?:\\/\\//i.test(rawHref)) desc.href = rawHref;
        }
        if (node.disabled === true || (node.hasAttribute && node.hasAttribute('disabled')) ||
            (node.getAttribute && node.getAttribute('aria-disabled') === 'true')) {
          desc.disabled = true;
        }
        elements.push(desc);
      }
    }

    // Never descend into form value containers for text extraction.
    if (FORM_VALUE_TAGS.has(tag)) return;

    if (HEADING_TAGS.has(tag) && headings.length < MAX_HEADINGS) {
      const h = visibleTextOf(node, 256);
      if (h) headings.push(h);
    }

    if (tag === 'A' && links.length < MAX_LINKS && node.getAttribute) {
      const rawHref = node.href || node.getAttribute('href') || '';
      if (typeof rawHref === 'string' && /^https?:\\/\\//i.test(rawHref)) {
        links.push({ text: visibleTextOf(node, 256), href: rawHref });
      }
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && textChunks.length > 0) pushText('\\n');
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) walkAll(children[i]);
    if (isBlock && textChunks.length > 0) pushText('\\n');
  };

  if (root) walkAll(root);

  return {
    title: typeof document !== 'undefined' ? String(document.title || '') : '',
    url: typeof location !== 'undefined' ? String(location.href || '') : '',
    text: textChunks.join('').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim(),
    headings,
    links,
    elements,
    truncated,
  };
})()`;

/** Sanitizes a raw extracted payload from the isolated world so form values,
 * hidden content, auth headers/tokens, and unsafe URLs can never leak. */
export function sanitizeExtractedPayload(
  viewId: string,
  raw: unknown,
  fallbackUrl: string,
  fallbackTitle: string,
  origin: string,
): DesktopBrowserReadResult {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const rawUrl = typeof obj.url === 'string' && obj.url ? obj.url : fallbackUrl;
  const url = sanitizeExtractedUrl(rawUrl, origin);
  if (!url) {
    return {
      status: 'unavailable',
      code: 'invalid_url',
      message: 'refused reading browser view with unsafe or Hub-origin URL',
    };
  }
  const title = sanitizeExtractedText(
    typeof obj.title === 'string' && obj.title ? obj.title : fallbackTitle,
    MAX_EXTRACTED_TITLE_CHARS,
  ).text.slice(0, MAX_EXTRACTED_TITLE_CHARS);
  const { text, truncated: textTruncated } = sanitizeExtractedText(typeof obj.text === 'string' ? obj.text : '', MAX_EXTRACTED_TEXT_BYTES);

  const headings: string[] = [];
  if (Array.isArray(obj.headings)) {
    for (const h of obj.headings) {
      if (headings.length >= MAX_EXTRACTED_HEADINGS) break;
      if (typeof h !== 'string') continue;
      const clean = sanitizeExtractedText(h, MAX_EXTRACTED_LABEL_CHARS).text.slice(0, MAX_EXTRACTED_LABEL_CHARS);
      if (clean) headings.push(clean);
    }
  }

  const links: ExtractedLink[] = [];
  if (Array.isArray(obj.links)) {
    for (const item of obj.links) {
      if (links.length >= MAX_EXTRACTED_LINKS) break;
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const href = sanitizeExtractedUrl(typeof rec.href === 'string' ? rec.href : '', origin);
      if (!href) continue;
      const label = sanitizeExtractedText(typeof rec.text === 'string' ? rec.text : '', MAX_EXTRACTED_LABEL_CHARS).text.slice(
        0,
        MAX_EXTRACTED_LABEL_CHARS,
      );
      links.push({ text: label, href });
    }
  }

  const elements: ExtractedElementDescriptor[] = [];
  if (Array.isArray(obj.elements)) {
    for (const item of obj.elements) {
      if (elements.length >= MAX_EXTRACTED_ELEMENTS) break;
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const tag =
        typeof rec.tag === 'string'
          ? rec.tag
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 32)
          : '';
      if (!tag) continue;
      const type =
        typeof rec.type === 'string'
          ? rec.type
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 32)
          : undefined;
      // Defense-in-depth: strictly exclude password and hidden inputs even if returned.
      if (tag === 'input' && (type === 'password' || type === 'hidden')) continue;
      const role =
        typeof rec.role === 'string'
          ? rec.role
              .toLowerCase()
              .replace(/[^a-z0-9-]/g, '')
              .slice(0, 64)
          : undefined;
      const name =
        typeof rec.name === 'string'
          ? sanitizeExtractedText(rec.name, MAX_EXTRACTED_LABEL_CHARS).text.slice(0, MAX_EXTRACTED_LABEL_CHARS)
          : undefined;
      const href = typeof rec.href === 'string' ? sanitizeExtractedUrl(rec.href, origin) || undefined : undefined;
      const disabled = rec.disabled === true ? true : undefined;
      elements.push({
        tag,
        ...(role ? { role } : {}),
        ...(name ? { name } : {}),
        ...(type ? { type } : {}),
        ...(href ? { href } : {}),
        ...(disabled ? { disabled } : {}),
      });
    }
  }

  return {
    status: 'ok',
    viewId,
    url,
    title,
    text,
    headings,
    links,
    elements,
    truncated: Boolean(obj.truncated || textTruncated),
  };
}

/** Runs the fixed extraction script inside an isolated world of `wc`.
 * Prefers `webContents.executeJavaScriptInIsolatedWorld`; if absent on an
 * adapter, falls back to an isolated CDP world (`Page.createIsolatedWorld` +
 * `Runtime.evaluate(contextId)`) and detaches immediately. NEVER uses main world 0. */
async function evaluateReadOnlyInIsolatedWorld(wc: BrowserWebContentsLike): Promise<unknown> {
  if (typeof wc.executeJavaScriptInIsolatedWorld === 'function') {
    return wc.executeJavaScriptInIsolatedWorld(EXTRACTOR_ISOLATED_WORLD_ID, [{ code: READ_BROWSER_EXTRACTOR_SCRIPT }], false);
  }
  const weAttached = !wc.debugger.isAttached();
  if (weAttached) wc.debugger.attach('1.3');
  try {
    const frameTree = (await wc.debugger.sendCommand('Page.getFrameTree')) as { frameTree?: { frame?: { id?: string } } } | undefined;
    const frameId = frameTree?.frameTree?.frame?.id;
    if (!frameId) throw new Error('missing main frame id');
    const world = (await wc.debugger.sendCommand('Page.createIsolatedWorld', {
      frameId,
      worldName: 'collab-browser-extractor',
      grantUniveralAccess: false,
    })) as { executionContextId?: number } | undefined;
    if (typeof world?.executionContextId !== 'number') throw new Error('isolated world creation failed');
    const evalRes = (await wc.debugger.sendCommand('Runtime.evaluate', {
      contextId: world.executionContextId,
      expression: READ_BROWSER_EXTRACTOR_SCRIPT,
      returnByValue: true,
      awaitPromise: false,
      userGesture: false,
    })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } } | undefined;
    if (evalRes?.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || 'isolated extractor exception');
    }
    return evalRes?.result?.value;
  } finally {
    if (weAttached) {
      try {
        if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
      } catch {
        // ignore
      }
    }
  }
}

/** Desktop `read_browser` / `list_browser` isolated document extractor bound to `BrowserHost`. */
export class BrowserExtractor {
  private readonly defaultTimeoutMs: number;

  constructor(private readonly opts: BrowserExtractorOptions) {
    this.defaultTimeoutMs = Math.min(MAX_EXTRACT_TIMEOUT_MS, Math.max(100, opts.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS));
  }

  /** Lists all tracked BrowserHost views with sanitized http(s) URLs. */
  listViews(): { status: 'ok'; views: DesktopBrowserViewInfo[] } {
    const views: DesktopBrowserViewInfo[] = [];
    for (const v of this.opts.host.listViews()) {
      const url = sanitizeExtractedUrl(v.url, this.opts.origin);
      if (!url) continue;
      views.push({
        viewId: v.viewId,
        url,
        title: sanitizeExtractedText(v.title, MAX_EXTRACTED_TITLE_CHARS).text.slice(0, MAX_EXTRACTED_TITLE_CHARS),
      });
    }
    return { status: 'ok', views };
  }

  /** Extracts sanitized visible document content from a tracked BrowserHost view
   * in an isolated world with bounded output and bounded timeout. */
  async readView(viewId: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<DesktopBrowserReadResult> {
    if (!viewId || typeof viewId !== 'string') {
      return { status: 'unavailable', code: 'not_found', message: 'invalid viewId' };
    }
    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) {
      return { status: 'unavailable', code: 'not_found', message: 'browser view is not tracked by BrowserHost' };
    }
    if (tracked.state === 'frozen') {
      await tracked.ensureUnfrozen();
    }
    const fresh = this.opts.host.getTrackedView(viewId);
    const wc = fresh?.webContents;
    if (!fresh || !wc || wc.isDestroyed()) {
      return { status: 'unavailable', code: 'not_found', message: 'browser view has no live WebContents' };
    }
    const currentUrl = wc.getURL() || fresh.url;
    if (!safeWebUrl(currentUrl, this.opts.origin)) {
      return { status: 'unavailable', code: 'invalid_url', message: 'refused reading unsafe or Hub-origin view' };
    }

    const timeoutMs = Math.min(MAX_EXTRACT_TIMEOUT_MS, Math.max(50, opts?.timeoutMs ?? this.defaultTimeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const raw = await new Promise<unknown>((resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        // Keep the timeout timer ref'd until finally clears it so a hung
        // extraction always rejects instead of letting the event loop exit.
        timer = setTimeout(() => reject(Object.assign(new Error('browser extraction timed out'), { code: 'timeout' })), timeoutMs);
        if (opts?.signal) {
          onAbort = () => reject(new Error('aborted'));
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
        evaluateReadOnlyInIsolatedWorld(wc).then(resolve, reject);
      });
      return sanitizeExtractedPayload(viewId, raw, currentUrl, wc.getTitle() || fresh.title, this.opts.origin);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'timeout') {
        return { status: 'unavailable', code: 'timeout', message: 'browser extraction timed out' };
      }
      return {
        status: 'unavailable',
        code: 'extract_failed',
        message: err.message || 'browser extraction failed',
      };
    } finally {
      clearTimeout(timer);
      if (onAbort && opts?.signal) opts.signal.removeEventListener('abort', onAbort);
    }
  }
}

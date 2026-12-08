// Isolated-world DOM scripts, keyboard definitions, and low-level utilities for CDP actions.
import { MAX_EXTRACTED_ELEMENTS } from '../browserExtractor';
import { MAX_SNAPSHOT_TEXT_BYTES } from './cdpTypes';

export const MODIFIER_BITS: Record<string, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

export interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  F1: { key: 'F1', code: 'F1', keyCode: 112 },
  F2: { key: 'F2', code: 'F2', keyCode: 113 },
  F3: { key: 'F3', code: 'F3', keyCode: 114 },
  F4: { key: 'F4', code: 'F4', keyCode: 115 },
  F5: { key: 'F5', code: 'F5', keyCode: 116 },
  F6: { key: 'F6', code: 'F6', keyCode: 117 },
  F7: { key: 'F7', code: 'F7', keyCode: 118 },
  F8: { key: 'F8', code: 'F8', keyCode: 119 },
  F9: { key: 'F9', code: 'F9', keyCode: 120 },
  F10: { key: 'F10', code: 'F10', keyCode: 121 },
  F11: { key: 'F11', code: 'F11', keyCode: 122 },
  F12: { key: 'F12', code: 'F12', keyCode: 123 },
};

export function resolveKeyDef(rawKey: string): KeyDef | undefined {
  if (!rawKey || rawKey.length > 32) return undefined;
  if (rawKey in NAMED_KEYS) return NAMED_KEYS[rawKey];
  if (rawKey.length === 1 && !/[\x00-\x1f\x7f]/.test(rawKey)) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(ch);
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : '';
    return { key: ch, code, keyCode: upper.charCodeAt(0), text: ch };
  }
  return undefined;
}

/** Fixed read-only isolated-world snapshot script: collects visible interactive
 * elements with deterministic `e1..eN` refs and CSS selectors while strictly
 * excluding form input values, checked states, passwords, hidden inputs,
 * hidden DOM, cookies, and web storage. */
export const CDP_SNAPSHOT_SCRIPT = `(() => {
  'use strict';
  const MAX_ELEMENTS = ${MAX_EXTRACTED_ELEMENTS};
  const MAX_TEXT = ${MAX_SNAPSHOT_TEXT_BYTES};
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'IFRAME', 'OBJECT', 'EMBED']);
  const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'OUTPUT']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'searchbox']);

  const isHidden = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag)) return true;
      if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.hasAttribute('inert'))) return true;
      if (cur.getAttribute && String(cur.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return true;
      if (tag === 'INPUT') {
        const t = String((cur.getAttribute && cur.getAttribute('type')) || 'text').toLowerCase();
        if (t === 'hidden' || t === 'password') return true;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden' || cur.style.visibility === 'collapse')) return true;
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
        } catch {}
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const cssEscape = (s) => String(s).replace(/([^A-Za-z0-9_-])/g, '\\\\$1');
  const buildSelector = (el) => {
    const id = el.getAttribute && el.getAttribute('id');
    if (id && /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/.test(id)) return '#' + cssEscape(id);
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const tag = String(cur.tagName || '').toLowerCase();
      if (!tag || tag === 'html' || tag === 'body') break;
      let seg = tag;
      if (cur.parentElement && cur.parentElement.children) {
        const sibs = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ') || String(el.tagName || '').toLowerCase();
  };

  const visibleText = (node, cap) => {
    const out = [];
    let n = 0;
    const walk = (cur) => {
      if (!cur || n >= cap) return;
      if (cur.nodeType === 3) {
        const s = String(cur.nodeValue || '').replace(/\\s+/g, ' ');
        if (s.trim()) { out.push(s); n += s.length; }
        return;
      }
      if (cur.nodeType !== 1) return;
      const tag = String(cur.tagName || '').toUpperCase();
      if (FORM_TAGS.has(tag) || isHidden(cur)) return;
      for (const ch of (cur.childNodes || [])) walk(ch);
    };
    walk(node);
    return out.join(' ').replace(/\\s+/g, ' ').trim();
  };

  const elements = [];
  const root = document.body || document.documentElement;
  if (root) {
    const walk = (el) => {
      if (!el || el.nodeType !== 1 || elements.length >= MAX_ELEMENTS) return;
      if (isHidden(el)) return;
      const tag = String(el.tagName || '').toUpperCase();
      const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role)) {
        const ref = 'e' + (elements.length + 1);
        const type = tag === 'INPUT' || tag === 'BUTTON' ? String((el.getAttribute && el.getAttribute('type')) || (tag === 'INPUT' ? 'text' : '')).toLowerCase() : '';
        const name = FORM_TAGS.has(tag)
          ? String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name'))) || '').trim()
          : String((el.getAttribute && el.getAttribute('aria-label')) || visibleText(el, 200) || '').trim();
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        elements.push({
          ref,
          tag: tag.toLowerCase(),
          ...(role ? { role } : {}),
          ...(type ? { type } : {}),
          ...(name ? { name: name.slice(0, 200) } : {}),
          selector: buildSelector(el),
          ...(rect ? { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: Math.round(rect.width), height: Math.round(rect.height) } : {}),
          ...(el.disabled === true || (el.hasAttribute && el.hasAttribute('disabled')) ? { disabled: true } : {}),
        });
      }
      if (FORM_TAGS.has(tag)) return;
      for (const ch of (el.children || [])) walk(ch);
    };
    walk(root);
  }
  return {
    url: typeof location !== 'undefined' ? String(location.href || '') : '',
    title: typeof document !== 'undefined' ? String(document.title || '') : '',
    text: root ? visibleText(root, MAX_TEXT) : '',
    elements,
  };
})()`;

export function buildLocateElementScript(selector: string, focusOnly: boolean, selectAll = false): string {
  const escaped = JSON.stringify(selector);
  return `(() => {
    'use strict';
    const el = document.querySelector(${escaped});
    if (!el) return { ok: false, error: 'selector_not_found' };
    if (el.hasAttribute && (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true')) {
      return { ok: false, error: 'element_hidden' };
    }
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) {
        return { ok: false, error: 'element_hidden' };
      }
    }
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    }
    if (${focusOnly ? 'true' : 'false'} && typeof el.focus === 'function') {
      el.focus();
    }
    if (${selectAll ? 'true' : 'false'} && typeof el.select === 'function') {
      try { el.select(); } catch {}
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 1, height: 1 };
    return {
      ok: true,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  })()`;
}

export function buildCheckSelectorScript(selector: string, requireVisible: boolean): string {
  const escaped = JSON.stringify(selector);
  return `(() => {
    'use strict';
    const el = document.querySelector(${escaped});
    if (!el) return { found: false };
    if (!${requireVisible ? 'true' : 'false'}) return { found: true };
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true')) return { found: false };
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return { found: false };
      }
      cur = cur.parentElement;
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 1, height: 1 };
    return { found: r.width > 0 && r.height > 0 };
  })()`;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    // Keep the sleep timer ref'd until resolved or aborted so awaited waits
    // cannot let the event loop exit while the Promise is still pending.
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function decodedBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

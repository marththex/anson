import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';

// Markdown is stored raw and sanitized on render (REQ-SEC-01, design 16.1).
// Layer 1: markdown-it with raw HTML off, images off and a scheme allow-list.
// Layer 2: DOMPurify with a tag, attribute and URL allow-list.

const ALLOWED_SCHEME = /^(?:https?|mailto):/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * True for http, https, mailto and scheme-less targets. Scheme-less includes relative paths,
 * fragments and protocol-relative `//host` links, which are external (allowed by REQ-SEC-01).
 */
export function isSafeUrl(url: string): boolean {
  // Strip control characters and whitespace that browsers ignore inside a scheme.
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '');
  if (ALLOWED_SCHEME.test(compact)) return true;
  if (HAS_SCHEME.test(compact)) return false;
  // No scheme: reject anything with a colon before the first slash, query or hash.
  return !/^[^/?#]*:/.test(compact);
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
md.disable(['image']);
md.validateLink = isSafeUrl;

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'p',
    'br',
    'hr',
    'a',
    'em',
    'strong',
    's',
    'code',
    'pre',
    'blockquote',
    'ul',
    'ol',
    'li',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
  ],
  ALLOWED_ATTR: ['href', 'title', 'rel', 'start', 'align'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
  RETURN_DOM_FRAGMENT: false,
};

let hooked = false;
function ensureHook(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName !== 'A') return;
    const href = node.getAttribute('href');
    if (href !== null && !isSafeUrl(href)) node.removeAttribute('href');
    node.removeAttribute('target');
    if (node.hasAttribute('href')) node.setAttribute('rel', 'noopener noreferrer nofollow');
    else node.removeAttribute('rel');
  });
}

/** Renders Markdown to a sanitized HTML string. Never returns raw HTML from the input. */
export function renderMarkdown(source: string): string {
  ensureHook();
  const html = md.render(source);
  return DOMPurify.sanitize(html, PURIFY_CONFIG);
}

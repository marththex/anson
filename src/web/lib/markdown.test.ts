import corpus from '../../../test/fixtures/xss-corpus.json';
import { isSafeUrl, renderMarkdown } from './markdown.js';

interface CorpusEntry {
  name: string;
  markdown: string;
}

const FORBIDDEN_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'style',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'button',
  'textarea',
  'img',
  'video',
  'audio',
  'source',
  'template',
  'noscript',
];
const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'data', 'xlink:href', 'srcdoc'];

function parse(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

function expectHarmless(html: string): void {
  const root = parse(html);
  for (const tag of FORBIDDEN_TAGS) expect(root.querySelectorAll(tag)).toHaveLength(0);
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.startsWith('on')).toBe(false);
      expect(attr.name).not.toBe('style');
      expect(attr.name).not.toBe('srcdoc');
    }
    for (const name of URL_ATTRS) {
      const value = el.getAttribute(name);
      if (value === null) continue;
      expect(name).toBe('href');
      expect(isSafeUrl(value)).toBe(true);
      const compact = value.replace(/\s/g, '').toLowerCase();
      expect(compact).not.toMatch(/^(javascript|data|vbscript|file|blob):/);
    }
    if (el.tagName === 'A' && el.hasAttribute('href')) {
      expect(el.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(el.hasAttribute('target')).toBe(false);
    }
  }
}

describe('renderMarkdown', () => {
  it('renders ordinary markdown', () => {
    const root = parse(renderMarkdown('# Title\n\n**bold** and _em_\n\n- a\n- b\n\n`code`'));
    expect(root.querySelector('h1')?.textContent).toBe('Title');
    expect(root.querySelector('strong')?.textContent).toBe('bold');
    expect(root.querySelectorAll('li')).toHaveLength(2);
    expect(root.querySelector('code')?.textContent).toBe('code');
  });

  it('adds rel to external links and never target', () => {
    const root = parse(
      renderMarkdown('[a](https://example.com) <https://b.example> [m](mailto:a@b.example)'),
    );
    const links = Array.from(root.querySelectorAll('a'));
    expect(links).toHaveLength(3);
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(a.hasAttribute('target')).toBe(false);
    }
  });

  it('keeps relative and fragment links', () => {
    const root = parse(renderMarkdown('[a](/boards/1) [b](#top)'));
    expect(Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/boards/1',
      '#top',
    ]);
  });

  it('renders protocol-relative links as external links', () => {
    const root = parse(renderMarkdown('[a](//evil.example/x)'));
    const a = root.querySelector('a');
    expect(a?.getAttribute('href')).toBe('//evil.example/x');
    expect(a?.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a?.hasAttribute('target')).toBe(false);
  });

  it('shows raw HTML as text and drops images', () => {
    const root = parse(renderMarkdown('<b>x</b> ![alt](https://example.com/a.png)'));
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<b>x</b>');
  });

  it('removes javascript and data hrefs but keeps the text', () => {
    const root = parse(renderMarkdown('[click](javascript:alert(1)) [d](data:text/html,x)'));
    expect(root.querySelectorAll('a[href]')).toHaveLength(0);
    expect(root.textContent).toContain('click');
  });

  it('has a corpus of at least 40 payloads', () => {
    expect((corpus as CorpusEntry[]).length).toBeGreaterThanOrEqual(40);
  });

  it.each((corpus as CorpusEntry[]).map((entry) => [entry.name, entry.markdown] as const))(
    'neutralizes XSS payload: %s',
    (_name, markdown) => {
      expectHarmless(renderMarkdown(markdown));
    },
  );
});

describe('isSafeUrl', () => {
  it.each([
    ['https://a.example', true],
    ['HTTP://a.example', true],
    ['mailto:a@b.example', true],
    ['/path?x=1:2', true],
    ['#frag', true],
    ['javascript:alert(1)', false],
    [' java\tscript:alert(1)', false],
    ['data:text/html,x', false],
    ['vbscript:x', false],
    ['foo:bar', false],
  ])('%s -> %s', (url, expected) => {
    expect(isSafeUrl(url)).toBe(expected);
  });
});

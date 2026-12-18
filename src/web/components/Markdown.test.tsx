import { render, screen } from '@testing-library/react';
import { Markdown } from './Markdown.js';

describe('Markdown', () => {
  it('renders sanitized markdown in a container', () => {
    const { container } = render(
      <Markdown
        source={
          '# Hello\n\n[ok](https://example.com) [bad](javascript:alert(1)) <script>x</script>'
        }
        className="extra"
      />,
    );
    expect(screen.getByRole('heading', { name: 'Hello' })).toBeInTheDocument();
    const ok = screen.getByRole('link', { name: 'ok' });
    expect(ok).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(screen.queryByRole('link', { name: 'bad' })).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.firstElementChild).toHaveClass('markdown', 'extra');
  });

  it('updates when the source changes', () => {
    const { rerender } = render(<Markdown source="one" />);
    expect(screen.getByText('one')).toBeInTheDocument();
    rerender(<Markdown source="two" />);
    expect(screen.getByText('two')).toBeInTheDocument();
  });
});

describe('dangerouslySetInnerHTML policy', () => {
  it('appears only in Markdown.tsx', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require('node:path') as typeof import('node:path');
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (
            /dangerouslySetInnerHTML|\.(?:inner|outer)HTML\s*=|insertAdjacentHTML/.test(
              fs.readFileSync(full, 'utf8'),
            )
          )
            hits.push(entry.name);
        }
      }
    };
    walk(path.join(process.cwd(), 'src', 'web'));
    expect(hits).toEqual(['Markdown.tsx']);
  });
});

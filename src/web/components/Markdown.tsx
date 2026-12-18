import { useMemo } from 'react';
import { renderMarkdown } from '../lib/markdown.js';

interface MarkdownProps {
  source: string;
  className?: string;
}

/** The only place that sets innerHTML. The string always comes from renderMarkdown (sanitized). */
export function Markdown({ source, className }: MarkdownProps) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  return (
    <div
      className={className ? `markdown ${className}` : 'markdown'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

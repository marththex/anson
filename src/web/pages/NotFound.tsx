import { Link } from 'react-router';
import type { ReactNode } from 'react';

/** One page for unknown routes, unknown boards and boards the user is not a member of. */
export function NotFound(): ReactNode {
  return (
    <section>
      <h1>Not found</h1>
      <p>This page does not exist.</p>
      <p>
        <Link to="/">Go to the start page</Link>
      </p>
    </section>
  );
}

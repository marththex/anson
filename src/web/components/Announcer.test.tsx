import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { Announcer, LiveRegions, useAnnouncer } from './Announcer.js';

function Trigger({ messages }: { messages: string[] }): React.ReactNode {
  const { announce, alert } = useAnnouncer();
  return (
    <>
      <button onClick={() => messages.forEach(announce)}>go</button>
      <button onClick={() => alert('Disk full')}>fail</button>
    </>
  );
}

function setup(messages: string[]): void {
  render(
    <Announcer>
      <Trigger messages={messages} />
    </Announcer>,
  );
}

describe('Announcer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('has one polite region and one alert region', () => {
    setup([]);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it('coalesces messages within 2 s into one update', () => {
    setup(['ANS-1 moved to Review', 'ANS-2 moved to Done']);
    act(() => screen.getByRole('button', { name: 'go' }).click());
    expect(screen.queryByText('ANS-1 moved to Review')).not.toBeInTheDocument();
    act(() => void jest.advanceTimersByTime(1999));
    expect(screen.queryByText('ANS-1 moved to Review')).not.toBeInTheDocument();
    act(() => void jest.advanceTimersByTime(1));
    expect(screen.getByText('ANS-1 moved to Review')).toBeInTheDocument();
    expect(screen.getByText('ANS-2 moved to Done')).toBeInTheDocument();
  });

  it('shows 3 lines then "N more updates"', () => {
    setup(['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
    act(() => screen.getByRole('button', { name: 'go' }).click());
    act(() => void jest.advanceTimersByTime(2000));
    expect(screen.getByText('a3')).toBeInTheDocument();
    expect(screen.queryByText('a4')).not.toBeInTheDocument();
    expect(screen.getByText('3 more updates')).toBeInTheDocument();
  });

  it('puts alerts in the alert region', () => {
    setup([]);
    act(() => screen.getByRole('button', { name: 'fail' }).click());
    expect(screen.getByRole('alert')).toHaveTextContent('Disk full');
  });

  it('does not update after unmount', () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = render(
      <Announcer>
        <Trigger messages={['x']} />
      </Announcer>,
    );
    act(() => screen.getByRole('button', { name: 'go' }).click());
    view.unmount();
    act(() => void jest.advanceTimersByTime(3000));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  describe('a copy of the live regions that mounts later', () => {
    function Late(): React.ReactNode {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>open</button>
          {open ? (
            <section aria-label="copy">
              <LiveRegions />
            </section>
          ) : null}
        </>
      );
    }
    function setupLate(): void {
      render(
        <Announcer>
          <Trigger messages={['ANS-1 moved to Review']} />
          <Late />
        </Announcer>,
      );
    }

    it('does not say an earlier alert or update again, only what comes after', () => {
      setupLate();
      act(() => screen.getByRole('button', { name: 'go' }).click());
      act(() => void jest.advanceTimersByTime(2000));
      act(() => screen.getByRole('button', { name: 'fail' }).click());
      expect(screen.getByRole('alert')).toHaveTextContent('Disk full');
      act(() => screen.getByRole('button', { name: 'open' }).click());
      const copy = screen.getByRole('region', { name: 'copy' });
      expect(copy.querySelector('[role="alert"]')).toBeEmptyDOMElement();
      expect(copy.querySelector('[aria-live="polite"]')).toBeEmptyDOMElement();
      // The page's own regions still hold their text.
      expect(screen.getAllByText('Disk full')).toHaveLength(1);
      // A new message reaches the copy too.
      act(() => screen.getByRole('button', { name: 'go' }).click());
      act(() => void jest.advanceTimersByTime(2000));
      expect(copy.querySelector('[aria-live="polite"]')).toHaveTextContent('ANS-1 moved to Review');
    });
  });
});

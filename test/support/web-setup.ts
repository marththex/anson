import { TextDecoder, TextEncoder } from 'node:util';
import '@testing-library/jest-dom';

// jsdom lacks these and react-router needs them at import time.
Object.assign(globalThis, { TextEncoder, TextDecoder });

// jsdom lacks some browser APIs the UI uses. These stubs only let components render under test.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.open = false;
  };
}

if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.showPopover) {
  HTMLElement.prototype.showPopover = function showPopover(this: HTMLElement): void {
    this.setAttribute('data-open', '');
  };
  HTMLElement.prototype.hidePopover = function hidePopover(this: HTMLElement): void {
    this.removeAttribute('data-open');
  };
  HTMLElement.prototype.togglePopover = function togglePopover(this: HTMLElement): boolean {
    return this.toggleAttribute('data-open');
  };
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

if (typeof globalThis.EventSource === 'undefined') {
  globalThis.EventSource = class {
    close(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
  } as unknown as typeof EventSource;
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => undefined;
}

if (!URL.createObjectURL) {
  URL.createObjectURL = () => 'blob:stub';
}

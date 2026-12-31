import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deriveMotionEnabled,
  useMotionPolicy,
} from '../motionPolicy';
import { usePresence, type PresencePhase } from '../usePresence';
import {
  SettingsPage,
  readWorkspacePreferences,
  writeWorkspacePreferences,
  type WorkspacePreferences,
} from '../../components/SettingsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Minimal DOM shim for running React 18 hooks & SettingsPage interactions in Vitest's node environment.
class FakeNode {
  nodeType: number;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  nodeValue: string | null = null;

  constructor(nodeType: number, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? '';
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = value;
      return;
    }
    this.childNodes = [];
    if (value !== '') {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<(event: unknown) => void>>();
  checked = false;
  type = '';
  value = '';
  hidden = false;
  tabIndex = 0;
  className = '';

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI = 'http://www.w3.org/1999/xhtml') {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = namespaceURI;
  }

  setAttribute(name: string, value: string) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'type') this.type = str;
    if (name === 'class') this.className = str;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean; stopPropagation?: () => void; preventDefault?: () => void }) {
    let stopped = false;
    const evt = {
      ...event,
      target: event.target ?? this,
      currentTarget: this as unknown,
      defaultPrevented: false,
      stopPropagation() {
        stopped = true;
      },
      preventDefault() {
        evt.defaultPrevented = true;
      },
    };
    let current: FakeNode | null = this;
    while (current) {
      if (current instanceof FakeElement) {
        evt.currentTarget = current;
        for (const fn of current.listeners.get(event.type) ?? []) {
          fn(evt);
        }
      }
      if (stopped || event.bubbles === false) break;
      current = current.parentNode;
    }
    return !evt.defaultPrevented;
  }

  focus() {}
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    super(9, null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, this);
    node.nodeValue = String(text);
    return node;
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, this);
    node.nodeValue = String(text);
    return node;
  }
}

function findElements(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const results: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) {
      results.push(node);
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(root);
  return results;
}

interface FakeMediaQueryList {
  matches: boolean;
  media: string;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  trigger: (nextMatches: boolean) => void;
  listenerCount: () => number;
}

function createFakeMatchMedia(initialMatches = false): {
  matchMedia: (query: string) => FakeMediaQueryList;
  mql: FakeMediaQueryList;
} {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mql: FakeMediaQueryList = {
    matches: initialMatches,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: vi.fn((event: string, fn: (e: MediaQueryListEvent) => void) => {
      if (event === 'change') listeners.add(fn);
    }),
    removeEventListener: vi.fn((event: string, fn: (e: MediaQueryListEvent) => void) => {
      if (event === 'change') listeners.delete(fn);
    }),
    addListener: vi.fn((fn: (e: MediaQueryListEvent) => void) => {
      listeners.add(fn);
    }),
    removeListener: vi.fn((fn: (e: MediaQueryListEvent) => void) => {
      listeners.delete(fn);
    }),
    trigger(nextMatches: boolean) {
      mql.matches = nextMatches;
      for (const fn of [...listeners]) {
        fn({ matches: nextMatches, media: mql.media } as MediaQueryListEvent);
      }
    },
    listenerCount: () => listeners.size,
  };
  return {
    matchMedia: vi.fn(() => mql),
    mql,
  };
}

describe('WorkspacePreferences persistence & sanitization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults disableTransitionalAnimations to false when storage is empty', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
    expect(readWorkspacePreferences()).toEqual({
      showAnalysisIndicators: true,
      showGraphTips: true,
      showLiveNotices: true,
      showChatSuggestions: true,
      disableTransitionalAnimations: false,
    });
  });

  it('migrates legacy stored JSON missing disableTransitionalAnimations while preserving existing flags', () => {
    vi.stubGlobal('localStorage', {
      getItem: () =>
        JSON.stringify({
          showAnalysisIndicators: false,
          showGraphTips: false,
          showLiveNotices: true,
        }),
    });
    expect(readWorkspacePreferences()).toEqual({
      showAnalysisIndicators: false,
      showGraphTips: false,
      showLiveNotices: true,
      showChatSuggestions: true,
      disableTransitionalAnimations: false,
    });
  });

  it('sanitizes corrupt JSON, arrays, null, and non-boolean disableTransitionalAnimations values', () => {
    for (const raw of ['{corrupt-json', '[]', 'null']) {
      vi.stubGlobal('localStorage', { getItem: () => raw });
      expect(readWorkspacePreferences().disableTransitionalAnimations).toBe(false);
    }

    for (const badValue of ['true', 1, 0, null, {}, []]) {
      vi.stubGlobal('localStorage', {
        getItem: () =>
          JSON.stringify({
            showAnalysisIndicators: false,
            showGraphTips: true,
            showLiveNotices: false,
            disableTransitionalAnimations: badValue,
          }),
      });
      expect(readWorkspacePreferences()).toEqual({
        showAnalysisIndicators: false,
        showGraphTips: true,
        showLiveNotices: false,
        showChatSuggestions: true,
        disableTransitionalAnimations: false,
      });
    }

    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({ disableTransitionalAnimations: true }),
    });
    expect(readWorkspacePreferences().disableTransitionalAnimations).toBe(true);
  });

  it('handles storage read/write exceptions cleanly without throwing', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError: access denied');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    expect(() => readWorkspacePreferences()).not.toThrow();
    expect(readWorkspacePreferences().disableTransitionalAnimations).toBe(false);
    expect(
      writeWorkspacePreferences({
        showAnalysisIndicators: true,
        showGraphTips: true,
        showLiveNotices: true,
        showChatSuggestions: true,
        disableTransitionalAnimations: true,
      })
    ).toBe(false);
  });

  it('writes preferences cleanly when storage is available', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    const next: WorkspacePreferences = {
      showAnalysisIndicators: false,
      showGraphTips: true,
      showLiveNotices: false,
      showChatSuggestions: true,
      disableTransitionalAnimations: true,
    };
    expect(writeWorkspacePreferences(next)).toBe(true);
    expect(setItem).toHaveBeenCalledWith('prebase_workspace_preferences_v1', JSON.stringify(next));
  });
});

class FakeHTMLIFrameElement {}

function stubWindow(overrides: Record<string, unknown> = {}) {
  vi.stubGlobal('window', {
    HTMLIFrameElement: FakeHTMLIFrameElement,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: vi.fn(() => 1),
    cancelAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    ...overrides,
  });
}

describe('Effective motion policy (deriveMotionEnabled & useMotionPolicy)', () => {
  let fakeDoc: FakeDocument;
  let container: FakeElement;
  let root: Root | null = null;

  beforeEach(() => {
    fakeDoc = new FakeDocument();
    container = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(container);
    vi.stubGlobal('document', fakeDoc);
    stubWindow();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    vi.unstubAllGlobals();
  });

  it('evaluates all 4 combinations of (disableTransitionalAnimations, systemReducedMotion)', () => {
    expect(deriveMotionEnabled(false, false)).toBe(true);
    expect(deriveMotionEnabled(true, false)).toBe(false);
    expect(deriveMotionEnabled(false, true)).toBe(false);
    expect(deriveMotionEnabled(true, true)).toBe(false);
  });

  it('sets dataset.motion, reacts live to matchMedia change events, and removes listener on unmount', () => {
    const { matchMedia, mql } = createFakeMatchMedia(false);
    (globalThis.window as unknown as { matchMedia: typeof matchMedia }).matchMedia = matchMedia;

    let latest: ReturnType<typeof useMotionPolicy> | null = null;
    function Harness({ disable }: { disable: boolean }) {
      latest = useMotionPolicy(disable);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { disable: false }));
    });

    expect(latest).toEqual({
      motionEnabled: true,
      systemReducedMotion: false,
      disableTransitionalAnimations: false,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('enabled');
    expect(mql.listenerCount()).toBe(1);

    act(() => {
      mql.trigger(true);
    });
    expect(latest).toEqual({
      motionEnabled: false,
      systemReducedMotion: true,
      disableTransitionalAnimations: false,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('disabled');

    act(() => {
      mql.trigger(false);
    });
    expect(latest).toEqual({
      motionEnabled: true,
      systemReducedMotion: false,
      disableTransitionalAnimations: false,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('enabled');

    act(() => {
      root!.unmount();
      root = null;
    });
    expect(mql.removeEventListener).toHaveBeenCalledTimes(1);
    expect(mql.listenerCount()).toBe(0);
    expect(fakeDoc.documentElement.dataset.motion).toBeUndefined();
  });

  it('handles unavailable or throwing matchMedia safely', () => {
    let latest: ReturnType<typeof useMotionPolicy> | null = null;
    function Harness({ disable }: { disable: boolean }) {
      latest = useMotionPolicy(disable);
      return null;
    }

    // Missing matchMedia
    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { disable: false }));
    });
    expect(latest).toEqual({
      motionEnabled: true,
      systemReducedMotion: false,
      disableTransitionalAnimations: false,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('enabled');

    // Throwing matchMedia
    act(() => {
      root!.unmount();
    });
    (globalThis.window as unknown as { matchMedia: () => never }).matchMedia = () => {
      throw new Error('matchMedia unsupported');
    };
    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { disable: true }));
    });
    expect(latest).toEqual({
      motionEnabled: false,
      systemReducedMotion: false,
      disableTransitionalAnimations: true,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('disabled');
  });

  it('re-enabling motion when already settled does not cause errors or stale side effects', () => {
    const { matchMedia } = createFakeMatchMedia(false);
    (globalThis.window as unknown as { matchMedia: typeof matchMedia }).matchMedia = matchMedia;

    let latest: ReturnType<typeof useMotionPolicy> | null = null;
    function Harness({ disable }: { disable: boolean }) {
      latest = useMotionPolicy(disable);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { disable: true }));
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('disabled');

    act(() => {
      root!.render(React.createElement(Harness, { disable: false }));
    });
    expect(latest).toEqual({
      motionEnabled: true,
      systemReducedMotion: false,
      disableTransitionalAnimations: false,
    });
    expect(fakeDoc.documentElement.dataset.motion).toBe('enabled');
  });
});

describe('usePresence lifecycle', () => {
  let fakeDoc: FakeDocument;
  let container: FakeElement;
  let root: Root | null = null;
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let cancelRafSpy: ReturnType<typeof vi.fn>;
  let clearTimeoutSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fakeDoc = new FakeDocument();
    container = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(container);
    rafQueue = new Map();
    nextRafId = 1;
    cancelRafSpy = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    clearTimeoutSpy = vi.fn((id: number) => {
      globalThis.clearTimeout(id);
    });

    vi.stubGlobal('document', fakeDoc);
    stubWindow({
      clearTimeout: clearTimeoutSpy,
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      }),
      cancelAnimationFrame: cancelRafSpy,
    });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts directly in open when restored-open and unmounted when restored-closed', () => {
    const phases: PresencePhase[] = [];
    function OpenHarness() {
      const state = usePresence(true, true, 300, 260);
      phases.push(state.phase);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(OpenHarness));
    });
    expect(phases).toEqual(['open']);
    expect(rafQueue.size).toBe(0);

    act(() => {
      root!.unmount();
    });

    const closedPhases: PresencePhase[] = [];
    function ClosedHarness() {
      const state = usePresence(false, true, 300, 260);
      closedPhases.push(state.phase);
      return null;
    }
    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(ClosedHarness));
    });
    expect(closedPhases).toEqual(['unmounted']);
  });

  it('open -> close -> reopen mid-flight prevents earlier fallback timer or stale finishExit from unmounting reopened pane', () => {
    let latest: ReturnType<typeof usePresence> | null = null;
    function Harness({ targetOpen, motionEnabled }: { targetOpen: boolean; motionEnabled: boolean }) {
      latest = usePresence(targetOpen, motionEnabled, 300, 260);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: true }));
    });
    expect(latest!.phase).toBe('open');

    // Start closing
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false, motionEnabled: true }));
    });
    expect(latest!.phase).toBe('closing');
    const staleFinishExit = latest!.finishExit;

    // Reopen mid-flight before finishExit or fallback timer fires: reverses directly to 'open'
    // from current interpolated geometry without resetting width to 0.
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: true }));
    });
    expect(latest!.phase).toBe('open');
    expect(latest!.isTransitioning).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // Stale finishExit must be a no-op because phase is no longer 'closing'
    act(() => {
      staleFinishExit();
    });
    expect(latest!.phase).toBe('open');
    expect(latest!.mounted).toBe(true);

    // Advance past close fallback duration (260 + 80 = 340ms): must not unmount,
    // and enterSettleTimerRef (300 + 40 = 340ms) settles isTransitioning to false.
    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(latest!.phase).toBe('open');
    expect(latest!.mounted).toBe(true);
    expect(latest!.isTransitioning).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // Close and reopen again, then verify finishEnter clears enterSettleTimerRef immediately
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false, motionEnabled: true }));
    });
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: true }));
    });
    expect(latest!.isTransitioning).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      latest!.finishEnter();
    });
    expect(latest!.isTransitioning).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('motionEnabled switching true -> false mid-entering or mid-closing settles immediately with zero pending timers', () => {
    let latest: ReturnType<typeof usePresence> | null = null;
    function Harness({ targetOpen, motionEnabled }: { targetOpen: boolean; motionEnabled: boolean }) {
      latest = usePresence(targetOpen, motionEnabled, 300, 260);
      return null;
    }

    // Mid-entering -> disable motion -> settles immediately to 'open'
    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: true }));
    });
    // Close first, then open to enter 'entering'
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false, motionEnabled: false }));
    });
    expect(latest!.phase).toBe('unmounted');

    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: true }));
    });
    expect(latest!.phase).toBe('entering');
    expect(rafQueue.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true, motionEnabled: false }));
    });
    expect(latest!.phase).toBe('open');
    expect(rafQueue.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Mid-closing -> disable motion -> settles immediately to 'unmounted'
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false, motionEnabled: true }));
    });
    expect(latest!.phase).toBe('closing');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false, motionEnabled: false }));
    });
    expect(latest!.phase).toBe('unmounted');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finishExit is a no-op when phase !== closing', () => {
    let latest: ReturnType<typeof usePresence> | null = null;
    function Harness({ targetOpen }: { targetOpen: boolean }) {
      latest = usePresence(targetOpen, true, 300, 260);
      return null;
    }

    root = createRoot(container as unknown as Element);
    // 'open'
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true }));
    });
    expect(latest!.phase).toBe('open');
    act(() => {
      latest!.finishExit();
    });
    expect(latest!.phase).toBe('open');

    // 'unmounted'
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false }));
    });
    act(() => {
      latest!.finishExit();
    });
    expect(latest!.phase).toBe('unmounted');

    // 'entering'
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true }));
    });
    expect(latest!.phase).toBe('entering');
    act(() => {
      latest!.finishExit();
    });
    expect(latest!.phase).toBe('entering');
  });

  it('cancels pending RAF and timers cleanly on unmount', () => {
    function Harness({ targetOpen }: { targetOpen: boolean }) {
      usePresence(targetOpen, true, 300, 260);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false }));
    });
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true }));
    });
    expect(rafQueue.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      root!.unmount();
      root = null;
    });
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(rafQueue.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('defers fallback exit and enter settle while elementRef still has a running CSS animation', () => {
    let playState: 'running' | 'finished' = 'running';
    const slotEl = {
      getAnimations: () => [{ playState }],
    } as unknown as HTMLElement;
    const slotRef = { current: slotEl };
    let latest: ReturnType<typeof usePresence> | null = null;

    function Harness({ targetOpen }: { targetOpen: boolean }) {
      latest = usePresence(targetOpen, true, 300, 260, slotRef);
      return null;
    }

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true }));
    });
    expect(latest!.phase).toBe('open');

    // Close pane while CSS width transition is delayed / still running past closeDurationMs + 80 (340ms)
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false }));
    });
    expect(latest!.phase).toBe('closing');

    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(latest!.phase).toBe('closing');
    expect(latest!.mounted).toBe(true);
    expect(latest!.isTransitioning).toBe(true);

    // Real transitionend -> finishExit unmounts immediately and clears deferred timer
    playState = 'finished';
    act(() => {
      latest!.finishExit();
    });
    expect(latest!.phase).toBe('unmounted');
    expect(latest!.mounted).toBe(false);
    expect(latest!.isTransitioning).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // Reopen pane while CSS width transition runs past openDurationMs + 40 (340ms)
    playState = 'running';
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: true }));
    });
    expect(latest!.phase).toBe('entering');
    // Flush raf1 and raf2
    act(() => {
      const cbs1 = Array.from(rafQueue.values());
      rafQueue.clear();
      cbs1.forEach((cb) => cb(16));
    });
    act(() => {
      const cbs2 = Array.from(rafQueue.values());
      rafQueue.clear();
      cbs2.forEach((cb) => cb(32));
    });
    expect(latest!.phase).toBe('open');
    expect(latest!.isTransitioning).toBe(true);

    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(latest!.isTransitioning).toBe(true);

    // Once animation finishes, deferred fallback settles isTransitioning cleanly
    playState = 'finished';
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(latest!.isTransitioning).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // If a CSS animation stays 'running' indefinitely without transitionend, bounded cap settles cleanly
    playState = 'running';
    act(() => {
      root!.render(React.createElement(Harness, { targetOpen: false }));
    });
    expect(latest!.phase).toBe('closing');
    act(() => {
      vi.advanceTimersByTime(340 + 350);
    });
    expect(latest!.phase).toBe('closing');
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(latest!.phase).toBe('unmounted');
    expect(latest!.mounted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('SettingsPage Appearance toggle', () => {
  let fakeDoc: FakeDocument;
  let container: FakeElement;
  let root: Root | null = null;

  beforeEach(() => {
    fakeDoc = new FakeDocument();
    container = fakeDoc.createElement('div');
    fakeDoc.body.appendChild(container);
    vi.stubGlobal('document', fakeDoc);
    stubWindow();
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    vi.unstubAllGlobals();
  });

  const basePrefs: WorkspacePreferences = {
    showAnalysisIndicators: false,
    showGraphTips: true,
    showLiveNotices: false,
    showChatSuggestions: true,
    disableTransitionalAnimations: false,
  };

  it('renders Disable transitional animations checkbox with descriptive copy and OS reduced-motion note conditions', () => {
    const htmlWithOsNote = renderToStaticMarkup(
      <SettingsPage
        onClose={() => {}}
        initialCategory="appearance"
        theme="dark"
        toggleTheme={() => {}}
        hideLabels={false}
        toggleHideLabels={() => {}}
        preferences={basePrefs}
        onPreferences={() => {}}
        systemReducedMotion={true}
        onOpenAnalysis={() => {}}
      >
        <div>AI child</div>
      </SettingsPage>
    );

    expect(htmlWithOsNote).toContain('Disable transitional animations');
    expect(htmlWithOsNote).toContain(
      'Open, close, expand and collapse sidebars, switch workspace tabs, transition between 3D and 2D graphs, and show menus instantly without transition animations.'
    );
    expect(htmlWithOsNote).toContain(
      'System reduced-motion preference is active; transitional animations remain disabled automatically.'
    );

    // Note is hidden when disableTransitionalAnimations=true
    const htmlWhenExplicitlyDisabled = renderToStaticMarkup(
      <SettingsPage
        onClose={() => {}}
        initialCategory="appearance"
        theme="dark"
        toggleTheme={() => {}}
        hideLabels={false}
        toggleHideLabels={() => {}}
        preferences={{ ...basePrefs, disableTransitionalAnimations: true }}
        onPreferences={() => {}}
        systemReducedMotion={true}
        onOpenAnalysis={() => {}}
      >
        <div>AI child</div>
      </SettingsPage>
    );
    expect(htmlWhenExplicitlyDisabled).not.toContain(
      'System reduced-motion preference is active; transitional animations remain disabled automatically.'
    );

    // Note is hidden when systemReducedMotion=false
    const htmlWhenOsMotionAllowed = renderToStaticMarkup(
      <SettingsPage
        onClose={() => {}}
        initialCategory="appearance"
        theme="dark"
        toggleTheme={() => {}}
        hideLabels={false}
        toggleHideLabels={() => {}}
        preferences={basePrefs}
        onPreferences={() => {}}
        systemReducedMotion={false}
        onOpenAnalysis={() => {}}
      >
        <div>AI child</div>
      </SettingsPage>
    );
    expect(htmlWhenOsMotionAllowed).not.toContain(
      'System reduced-motion preference is active; transitional animations remain disabled automatically.'
    );
  });

  it('toggles disableTransitionalAnimations via functional onPreferences and preserves other preferences', () => {
    let currentPrefs = { ...basePrefs };
    const onPreferences = vi.fn(
      (updater: WorkspacePreferences | ((prev: WorkspacePreferences) => WorkspacePreferences)) => {
        currentPrefs = typeof updater === 'function' ? updater(currentPrefs) : updater;
      }
    );

    root = createRoot(container as unknown as Element);
    act(() => {
      root!.render(
        <SettingsPage
          onClose={() => {}}
          initialCategory="appearance"
          theme="dark"
          toggleTheme={() => {}}
          hideLabels={false}
          toggleHideLabels={() => {}}
          preferences={currentPrefs}
          onPreferences={onPreferences}
          systemReducedMotion={false}
          onOpenAnalysis={() => {}}
        >
          <div>AI child</div>
        </SettingsPage>
      );
    });

    const rows = findElements(
      container,
      (el) => el.tagName === 'LABEL' && el.textContent.includes('Disable transitional animations')
    );
    expect(rows).toHaveLength(1);
    const checkbox = findElements(rows[0], (el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0];
    expect(checkbox).toBeDefined();
    expect(checkbox.checked).toBe(false);

    act(() => {
      checkbox.checked = true;
      checkbox.dispatchEvent({ type: 'click', bubbles: true });
    });

    expect(onPreferences).toHaveBeenCalledTimes(1);
    expect(typeof onPreferences.mock.calls[0][0]).toBe('function');
    expect(currentPrefs).toEqual({
      showAnalysisIndicators: false,
      showGraphTips: true,
      showLiveNotices: false,
      showChatSuggestions: true,
      disableTransitionalAnimations: true,
    });
  });
});

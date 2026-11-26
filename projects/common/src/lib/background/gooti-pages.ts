import browser from 'webextension-polyfill';
import { BackgroundCommon } from './background-common';

/**
 * How the background opens Gooti's own pages for a site: the unlock and identity window and the
 * permission prompts. Desktop browsers open a small popup window. Firefox for Android has no
 * windows, so there each page opens as a tab, and the site's tab comes back when it closes.
 */
export interface GootiPages {
  /** True when pages open as tabs (Firefox for Android). */
  readonly asTabs: boolean;
  open(page: GootiPageRequest): Promise<void>;
  /** The page has answered. A tab is closed here; a popup window closes itself. */
  answered(id: string): void;
}

export interface GootiPageRequest {
  /** The id in the page's URL, which its answer carries. */
  id: string;
  /** Relative to the extension, or a full extension URL. */
  url: string;
  width: number;
  height: number;
  /** The tab of the site that asked, shown again when a tab page closes. */
  siteTabId?: number;
  /**
   * Tabs only: the page's tab closed. Called after an answer too, so it must do nothing for a
   * request that is already settled.
   */
  onClosed: () => void;
}

/** True where the browser can open popup windows. False on Firefox for Android. */
export function canOpenWindows(): boolean {
  return typeof browser.windows?.create === 'function';
}

export function defaultGootiPages(backgroundCommon: BackgroundCommon): GootiPages {
  return canOpenWindows() ? new WindowPages(backgroundCommon) : new TabPages();
}

/** Desktop browsers: a popup window near the browser window. The page closes itself. */
export class WindowPages implements GootiPages {
  readonly asTabs = false;

  constructor(private readonly backgroundCommon: BackgroundCommon) {}

  async open(page: GootiPageRequest): Promise<void> {
    const bounds = await this.backgroundCommon.getPosition(page.width, page.height);
    try {
      await browser.windows.create({
        url: page.url,
        type: 'popup',
        focused: true,
        ...bounds,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      if (!detail.includes('visible screen space')) {
        throw error;
      }
      this.backgroundCommon.debug('Popup bounds were off screen. Opening without a position.');
      await browser.windows.create({
        url: page.url,
        type: 'popup',
        width: page.width,
        height: page.height,
        focused: true,
      });
    }
  }

  answered(): void {
    // The window closes itself after it answers.
  }
}

/** The parts of `browser.tabs` and `browser.runtime` that tab pages use. */
export interface TabsApi {
  create(properties: { url: string; active: boolean }): Promise<{ id?: number }>;
  remove(tabId: number): Promise<void>;
  update(tabId: number, properties: { active: boolean }): Promise<unknown>;
  onRemoved: { addListener(listener: (tabId: number) => void): void };
  getURL(path: string): string;
  /** Any extension call: one now and then keeps the background running while a tab waits. */
  keepAlive(): Promise<unknown>;
}

/** Firefox stops an idle background after about 30 seconds; a call every 20 seconds prevents it. */
export const KEEP_ALIVE_MS = 20_000;

interface OpenTab {
  tabId?: number;
  siteTabId?: number;
  onClosed: () => void;
  /** The page answered before its tab was known: close it as soon as it is. */
  answered: boolean;
}

/**
 * Firefox for Android: each page opens as a tab. Closing the tab without an answer counts as
 * closing the window on desktop, and the site's tab comes back to the front. The background stays
 * awake while a tab waits, since the site's request is lost if it stops.
 */
export class TabPages implements GootiPages {
  readonly asTabs = true;
  readonly #open = new Map<string, OpenTab>();
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly api: TabsApi = browserTabsApi()) {
    api.onRemoved.addListener((tabId) => this.#removed(tabId));
  }

  async open(page: GootiPageRequest): Promise<void> {
    const entry: OpenTab = {
      siteTabId: page.siteTabId,
      onClosed: page.onClosed,
      answered: false,
    };
    this.#open.set(page.id, entry);
    this.#keepAwake();
    try {
      const tab = await this.api.create({ url: this.#fullUrl(page.url), active: true });
      entry.tabId = tab.id;
    } catch (error) {
      this.#open.delete(page.id);
      this.#sleepIfIdle();
      throw error;
    }
    if (entry.answered) {
      this.#close(page.id);
    }
  }

  answered(id: string): void {
    const entry = this.#open.get(id);
    if (!entry) {
      return;
    }
    entry.answered = true;
    if (entry.tabId !== undefined) {
      this.#close(id);
    }
  }

  #close(id: string): void {
    const tabId = this.#open.get(id)?.tabId;
    if (tabId === undefined) {
      return;
    }
    // The tab may have closed itself already; onRemoved does the rest either way.
    void this.api.remove(tabId).catch(() => this.#removed(tabId));
  }

  #removed(tabId: number): void {
    for (const [id, entry] of this.#open) {
      if (entry.tabId !== tabId) {
        continue;
      }
      this.#open.delete(id);
      this.#sleepIfIdle();
      if (entry.siteTabId !== undefined) {
        void this.api.update(entry.siteTabId, { active: true }).catch(() => undefined);
      }
      entry.onClosed();
      return;
    }
  }

  #fullUrl(url: string): string {
    return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : this.api.getURL(url);
  }

  #keepAwake(): void {
    if (this.#timer !== undefined) {
      return;
    }
    this.#timer = setInterval(() => {
      void this.api.keepAlive().catch(() => undefined);
    }, KEEP_ALIVE_MS);
  }

  #sleepIfIdle(): void {
    if (this.#open.size > 0 || this.#timer === undefined) {
      return;
    }
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

function browserTabsApi(): TabsApi {
  return {
    create: (properties) => browser.tabs.create(properties),
    remove: (tabId) => browser.tabs.remove(tabId),
    update: (tabId, properties) => browser.tabs.update(tabId, properties),
    onRemoved: browser.tabs.onRemoved,
    getURL: (path) => browser.runtime.getURL(path),
    keepAlive: () => browser.runtime.getPlatformInfo(),
  };
}

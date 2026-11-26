import { KEEP_ALIVE_MS, TabPages, TabsApi } from './gooti-pages';

/** A fake `browser.tabs`: records calls and lets a test close tabs. */
class FakeTabs implements TabsApi {
  readonly created: { url: string; active: boolean }[] = [];
  readonly removed: number[] = [];
  readonly shown: number[] = [];
  pings = 0;
  failCreate = false;
  /** Hold `create` until the test calls `finishCreate`. */
  holdCreate = false;
  #nextId = 100;
  #listeners: ((tabId: number) => void)[] = [];
  #held: (() => void)[] = [];

  create(properties: { url: string; active: boolean }): Promise<{ id?: number }> {
    this.created.push(properties);
    if (this.failCreate) {
      return Promise.reject(new Error('no tab'));
    }
    const id = this.#nextId++;
    if (this.holdCreate) {
      return new Promise((resolve) => this.#held.push(() => resolve({ id })));
    }
    return Promise.resolve({ id });
  }

  finishCreate(): void {
    for (const release of this.#held.splice(0)) {
      release();
    }
  }

  remove(tabId: number): Promise<void> {
    this.removed.push(tabId);
    this.close(tabId);
    return Promise.resolve();
  }

  update(tabId: number): Promise<unknown> {
    this.shown.push(tabId);
    return Promise.resolve();
  }

  onRemoved = {
    addListener: (listener: (tabId: number) => void) => {
      this.#listeners.push(listener);
    },
  };

  getURL(path: string): string {
    return `moz-extension://gooti/${path}`;
  }

  keepAlive(): Promise<unknown> {
    this.pings += 1;
    return Promise.resolve();
  }

  /** The user closes a tab, or the browser reports a removal. */
  close(tabId: number): void {
    for (const listener of this.#listeners) {
      listener(tabId);
    }
  }
}

describe('TabPages (Firefox for Android)', () => {
  let tabs: FakeTabs;
  let pages: TabPages;

  beforeEach(() => {
    tabs = new FakeTabs();
    pages = new TabPages(tabs);
  });

  it('opens a page as an active tab with the full extension URL', async () => {
    await pages.open({ id: 'p1', url: 'prompt.html?id=p1', width: 375, height: 600, onClosed: () => undefined });
    expect(tabs.created).toEqual([{ url: 'moz-extension://gooti/prompt.html?id=p1', active: true }]);
  });

  it('keeps a full URL as it is', async () => {
    const url = 'moz-extension://gooti/index.html?source=background&id=u1';
    await pages.open({ id: 'u1', url, width: 475, height: 600, onClosed: () => undefined });
    expect(tabs.created[0].url).toBe(url);
  });

  it('reports a closed tab once and shows the site tab again', async () => {
    const onClosed = jasmine.createSpy('onClosed');
    await pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, siteTabId: 7, onClosed });

    tabs.close(100);
    tabs.close(100);

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(tabs.shown).toEqual([7]);
  });

  it('ignores tabs it did not open', async () => {
    const onClosed = jasmine.createSpy('onClosed');
    await pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, onClosed });

    tabs.close(7);

    expect(onClosed).not.toHaveBeenCalled();
  });

  it('closes the tab after an answer', async () => {
    const onClosed = jasmine.createSpy('onClosed');
    await pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, siteTabId: 7, onClosed });

    pages.answered('p1');

    expect(tabs.removed).toEqual([100]);
    expect(tabs.shown).toEqual([7]);
    // The background ignores this call for a settled request.
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('closes the tab once it exists when the answer came first', async () => {
    tabs.holdCreate = true;
    const opened = pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, onClosed: () => undefined });

    pages.answered('p1');
    expect(tabs.removed).toEqual([]);

    tabs.finishCreate();
    await opened;
    expect(tabs.removed).toEqual([100]);
  });

  it('does nothing for an answer to an unknown page', () => {
    pages.answered('nobody');
    expect(tabs.removed).toEqual([]);
  });

  it('rejects when the tab cannot open, and forgets the page', async () => {
    tabs.failCreate = true;
    const onClosed = jasmine.createSpy('onClosed');

    await expectAsync(
      pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, onClosed }),
    ).toBeRejectedWithError('no tab');
    pages.answered('p1');

    expect(tabs.removed).toEqual([]);
    expect(onClosed).not.toHaveBeenCalled();
  });

  describe('keeping the background awake', () => {
    beforeEach(() => jasmine.clock().install());
    afterEach(() => jasmine.clock().uninstall());

    it('calls the browser while a tab is open and stops after the last one closes', async () => {
      const first = pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, onClosed: () => undefined });
      const second = pages.open({ id: 'p2', url: 'prompt.html', width: 375, height: 600, onClosed: () => undefined });
      await Promise.all([first, second]);

      jasmine.clock().tick(KEEP_ALIVE_MS * 2);
      expect(tabs.pings).toBe(2);

      tabs.close(100);
      jasmine.clock().tick(KEEP_ALIVE_MS);
      expect(tabs.pings).toBe(3);

      tabs.close(101);
      jasmine.clock().tick(KEEP_ALIVE_MS * 3);
      expect(tabs.pings).toBe(3);
    });

    it('stops when the only tab cannot open', async () => {
      tabs.failCreate = true;
      await expectAsync(
        pages.open({ id: 'p1', url: 'prompt.html', width: 375, height: 600, onClosed: () => undefined }),
      ).toBeRejected();

      jasmine.clock().tick(KEEP_ALIVE_MS * 3);
      expect(tabs.pings).toBe(0);
    });
  });

});

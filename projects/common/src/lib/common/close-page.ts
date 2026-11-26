import browser from 'webextension-polyfill';

/**
 * Closes a Gooti page that the background opened for a site. On desktop that is a popup window,
 * which `window.close()` closes. Firefox for Android opens it as a tab, which a page usually may
 * not close with `window.close()`, so the tab is removed instead.
 */
export async function closeGootiPage(): Promise<void> {
  if (typeof browser.windows?.create === 'function') {
    window.close();
    return;
  }
  try {
    const tab = await browser.tabs.getCurrent();
    if (tab?.id !== undefined) {
      await browser.tabs.remove(tab.id);
      return;
    }
  } catch {
    // Fall back to the window below.
  }
  window.close();
}

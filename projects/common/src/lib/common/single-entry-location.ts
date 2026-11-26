import { HashLocationStrategy, LocationStrategy } from '@angular/common';
import { Injectable, Provider } from '@angular/core';
import { canOpenWindows } from '../background/gooti-pages';

/**
 * Firefox lets a page close itself with `window.close()` only while it has one history entry.
 * The toolbar popup on Firefox for Android is such a page, so there every navigation replaces
 * the entry instead of adding one. Android's Back button then closes the popup from any screen.
 */
@Injectable()
export class SingleEntryHashLocationStrategy extends HashLocationStrategy {
  override pushState(state: unknown, title: string, path: string, queryParams: string): void {
    this.replaceState(state, title, path, queryParams);
  }
}

/** Put after `provideRouter(..., withHashLocation())`: the later provider wins. */
export function providePopupLocation(): Provider {
  return {
    provide: LocationStrategy,
    useClass: canOpenWindows() ? HashLocationStrategy : SingleEntryHashLocationStrategy,
  };
}

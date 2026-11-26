import { APP_BASE_HREF, PlatformLocation } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { SingleEntryHashLocationStrategy } from './single-entry-location';

describe('SingleEntryHashLocationStrategy', () => {
  let platform: jasmine.SpyObj<PlatformLocation>;
  let strategy: SingleEntryHashLocationStrategy;

  beforeEach(() => {
    platform = jasmine.createSpyObj<PlatformLocation>('PlatformLocation', [
      'pushState',
      'replaceState',
      'onPopState',
      'onHashChange',
      'getBaseHrefFromDOM',
    ]);
    TestBed.configureTestingModule({
      providers: [
        SingleEntryHashLocationStrategy,
        { provide: PlatformLocation, useValue: platform },
        { provide: APP_BASE_HREF, useValue: '' },
      ],
    });
    strategy = TestBed.inject(SingleEntryHashLocationStrategy);
  });

  it('replaces the history entry instead of adding one', () => {
    strategy.pushState(null, '', '/home/sites', '');

    expect(platform.pushState).not.toHaveBeenCalled();
    expect(platform.replaceState).toHaveBeenCalledOnceWith(null, '', '#/home/sites');
  });

  it('still replaces when asked to', () => {
    strategy.replaceState(null, '', '/home/info', '');

    expect(platform.replaceState).toHaveBeenCalledOnceWith(null, '', '#/home/info');
  });
});

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { By } from '@angular/platform-browser';

import { HomeComponent } from './home.component';

describe('HomeComponent', () => {
  let component: HomeComponent;
  let fixture: ComponentFixture<HomeComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HomeComponent],
      providers: [{ provide: ActivatedRoute, useValue: {} }],
    })
    .compileComponents();

    fixture = TestBed.createComponent(HomeComponent);
    component = fixture.componentInstance;
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('replaces the history entry on all five tab links', () => {
    fixture.detectChanges();
    const links = fixture.debugElement
      .queryAll(By.directive(RouterLink))
      .map((d) => d.injector.get(RouterLink));
    expect(links.length).toBe(5);
    expect(links.every((l) => l.replaceUrl)).toBeTrue();
  });
});

import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Alerts } from './alerts';

@Component({
  imports: [Alerts],
  template: `<main tabindex="-1">
    <of-alerts [items]="items()" (dismiss)="remove($event)" />
  </main>`,
})
class Page {
  readonly items = signal(['One', 'Two']);
  remove(index: number): void {
    this.items.update((list) => list.filter((_, i) => i !== index));
  }
}

describe('Alerts', () => {
  it('hands the focus on when one is dismissed', async () => {
    const fixture = TestBed.createComponent(Page);
    const el: HTMLElement = fixture.nativeElement;
    document.body.append(el);
    await fixture.whenStable();
    const buttons = () => el.querySelectorAll('button');
    buttons()[1].focus();
    buttons()[1].click();
    await fixture.whenStable();
    expect(buttons().length).toBe(1);
    expect(document.activeElement).toBe(buttons()[0]);
    buttons()[0].click();
    await fixture.whenStable();
    expect(document.activeElement).toBe(el.querySelector('main'));
  });
});

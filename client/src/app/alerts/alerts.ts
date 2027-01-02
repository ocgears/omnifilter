import { Component, Injector, inject, input, output } from '@angular/core';
import { refocus } from '../focus';

// A dismissable list of errors or notices.
@Component({
  selector: 'of-alerts',
  template: `
    @if (items().length) {
      <!-- The live region wraps the list: a role on the <ul> itself would
      take away its list role, leaving the <li>s outside any list. -->
      <div [attr.role]="kind() === 'error' ? 'alert' : 'status'">
        <ul class="alerts" [class]="kind()">
          @for (item of items(); track $index) {
            <li>
              <span>{{ item }}</span>
              <button
                type="button"
                class="icon-button"
                (click)="close($index)"
                aria-label="Dismiss"
              >
                &times;
              </button>
            </li>
          }
        </ul>
      </div>
    }
  `,
  styles: `
    .alerts {
      list-style: none;
      margin: 0 0 var(--gap);
      padding: 0;
      display: grid;
      gap: 0.5rem;
    }
    li {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.25rem 0.25rem 0.25rem 1rem;
      border-radius: var(--radius);
      border: 1px solid;
    }
    span {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .error li {
      background: var(--error-bg);
      border-color: var(--error-border);
      color: var(--error-text);
    }
    .info li {
      background: var(--info-bg);
      border-color: var(--info-border);
      color: var(--info-text);
    }
  `,
})
export class Alerts {
  private readonly injector = inject(Injector);

  readonly items = input.required<readonly string[]>();
  readonly kind = input<'error' | 'info'>('error');
  readonly dismiss = output<number>();

  // The focus goes on to another one, or back to the page's main part.
  close(index: number): void {
    this.dismiss.emit(index);
    refocus(this.injector, ['of-alerts button', 'main']);
  }
}

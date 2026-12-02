import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
} from '@angular/core';
import { MatButton } from '@angular/material/button';
import {
  MAT_DIALOG_DATA,
  MatDialogActions,
  MatDialogClose,
  MatDialogContent,
  MatDialogRef,
  MatDialogTitle,
} from '@angular/material/dialog';
import { MatFormField, MatLabel } from '@angular/material/form-field';
import { MatInput } from '@angular/material/input';
import { TranslatePipe } from '@ngx-translate/core';
import { SnackService } from '../../../core/snack/snack.service';
import { T } from '../../../t.const';
import type { Task } from '../task.model';
import { isValidWeeklyReason } from './weekly-task-state';
import { WeeklyTaskService } from './weekly-task.service';

@Component({
  selector: 'dialog-weekly-cancel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    MatButton,
    MatDialogActions,
    MatDialogClose,
    MatDialogContent,
    MatDialogTitle,
    MatFormField,
    MatInput,
    MatLabel,
    TranslatePipe,
  ],
  template: `
    <h2 mat-dialog-title>{{ T.F.TASK.CMP.MARK_WONT_DO | translate }}</h2>
    <form (submit)="$event.preventDefault(); submit()">
      <mat-dialog-content>
        <mat-form-field>
          <mat-label>{{ T.F.TASK.CMP.WONT_DO_REASON | translate }}</mat-label>
          <textarea
            #reasonInput
            matInput
            required
            [readOnly]="pending()"
            (input)="reason.set(reasonInput.value)"
          ></textarea>
        </mat-form-field>
        <p>{{ T.F.TASK.CMP.WONT_DO_QUESTION | translate }}</p>
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button
          mat-button
          mat-dialog-close
          type="button"
          [disabled]="pending()"
        >
          {{ T.G.CLOSE | translate }}
        </button>
        <button
          mat-flat-button
          color="primary"
          type="submit"
          [disabled]="!canSubmit()"
        >
          {{ T.F.TASK.CMP.WONT_DO_APPLY | translate }}
        </button>
      </mat-dialog-actions>
    </form>
  `,
})
export class DialogWeeklyCancelComponent {
  private readonly _shownTask = inject<Task>(MAT_DIALOG_DATA);
  private readonly _dialog =
    inject<MatDialogRef<DialogWeeklyCancelComponent>>(MatDialogRef);
  private readonly _weekly = inject(WeeklyTaskService);
  private readonly _snack = inject(SnackService);

  protected readonly T = T;
  protected readonly reason = signal('');
  protected readonly pending = signal(false);
  protected readonly canSubmit = computed(
    () => !this.pending() && isValidWeeklyReason(this.reason().trim()),
  );

  protected async submit(): Promise<void> {
    if (!this.canSubmit()) return;
    this.pending.set(true);
    const disableClose = this._dialog.disableClose;
    this._dialog.disableClose = true;
    try {
      await this._weekly.executeNativeCancel(this._shownTask, this.reason().trim());
      this._dialog.close();
    } catch {
      this.pending.set(false);
      this._dialog.disableClose = disableClose;
      this._snack.open({ type: 'ERROR', msg: T.GLOBAL_SNACK.ACTION_REJECTED });
    }
  }
}

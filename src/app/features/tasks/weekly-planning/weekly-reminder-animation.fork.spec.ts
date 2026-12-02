import {
  ɵAnimationRendererFactory as AnimationRendererFactory,
  ɵcreateEngine as createAnimationEngine,
} from '@angular/animations/browser';
import {
  Component,
  DOCUMENT,
  inject,
  input,
  NgZone,
  RendererFactory2,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef, MatDialogState } from '@angular/material/dialog';
import { ɵDomRendererFactory2 as DomRendererFactory } from '@angular/platform-browser';
import { provideMockStore } from '@ngrx/store/testing';
import { TranslateModule } from '@ngx-translate/core';
import { EMPTY, of } from 'rxjs';
import { DateService } from '../../../core/date/date.service';
import { IssueSyncStateService } from '../../issue/two-way-sync/issue-sync-state.service';
import { INBOX_PROJECT } from '../../project/project.const';
import { ProjectService } from '../../project/project.service';
import { ReminderService } from '../../reminder/reminder.service';
import { TagListComponent } from '../../tag/tag-list/tag-list.component';
import { selectTodayTaskIds } from '../../work-context/store/work-context.selectors';
import { T } from '../../../t.const';
import { DialogViewTaskRemindersComponent } from '../dialog-view-task-reminders/dialog-view-task-reminders.component';
import { DEFAULT_TASK, type Task, type TaskWithReminderData } from '../task.model';
import { TaskService } from '../task.service';

@Component({ selector: 'tag-list', template: '' })
class TagListStub {
  readonly task = input.required<Task>();
  readonly isShowProjectTagAlways = input(false);
  readonly isProjectTagClickable = input(true);
}

const turn = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('reminder completion during the live leave animation', () => {
  it('moves focus from the clicked reminder while Angular still renders its leaving row', async () => {
    const remindAt = Date.now() - 10_000;
    const reminders = ['first', 'second'].map(
      (id): TaskWithReminderData => ({
        ...DEFAULT_TASK,
        id,
        title: id,
        projectId: INBOX_PROJECT.id,
        dueWithTime: remindAt,
        remindAt,
        reminderData: { remindAt },
      }),
    );
    let accept!: (accepted: boolean) => void;
    const accepted = new Promise<boolean>((resolve) => (accept = resolve));
    const setDone = jasmine.createSpy('setDone').and.returnValue(accepted);
    await TestBed.configureTestingModule({
      imports: [DialogViewTaskRemindersComponent, TranslateModule.forRoot()],
      providers: [
        {
          provide: RendererFactory2,
          useFactory: () =>
            new AnimationRendererFactory(
              inject(DomRendererFactory),
              createAnimationEngine('animations', inject(DOCUMENT)),
              inject(NgZone),
            ),
        },
        provideMockStore({ selectors: [{ selector: selectTodayTaskIds, value: [] }] }),
        { provide: MAT_DIALOG_DATA, useValue: { reminders } },
        { provide: MatDialogRef, useValue: { getState: () => MatDialogState.OPEN } },
        {
          provide: ReminderService,
          useValue: {
            onRemindersActive$: EMPTY,
            suppressReminderUiAfterDismiss: jasmine.createSpy('suppress reminder'),
          },
        },
        { provide: ProjectService, useValue: {} },
        { provide: IssueSyncStateService, useValue: { isMissing: () => false } },
        { provide: DateService, useValue: { todayStr: () => '2026-12-30' } },
        {
          provide: TaskService,
          useValue: {
            setDone,
            getByIdsLive$: (ids: string[]) =>
              of(reminders.filter(({ id }) => ids.includes(id))),
          },
        },
      ],
    })
      .overrideComponent(DialogViewTaskRemindersComponent, {
        remove: { imports: [TagListComponent] },
        add: { imports: [TagListStub] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(DialogViewTaskRemindersComponent);
    const host = fixture.nativeElement as HTMLElement;
    document.body.appendChild(host);
    const markButton = (id: string): HTMLButtonElement => {
      const button = host.querySelector<HTMLButtonElement>(
        `.task[data-id="${id}"] button[aria-label="${T.F.TASK.D_REMINDER_VIEW.MARK_AS_DONE}"]`,
      );
      if (!button) throw new Error(`Missing mark-done button for ${id}`);
      return button;
    };
    try {
      fixture.detectChanges();
      await turn(300);
      const first = markButton('first');
      first.focus();
      first.click();
      expect(setDone).toHaveBeenCalledOnceWith('first');
      accept(true);
      await accepted;
      fixture.detectChanges();
      await turn();
      expect(host.contains(first)).toBeTrue();
      expect(document.activeElement).toBe(markButton('second'));
    } finally {
      fixture.destroy();
      host.remove();
    }
  });
});

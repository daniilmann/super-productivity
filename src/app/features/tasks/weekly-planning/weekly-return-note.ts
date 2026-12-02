import type { WeeklyOperation } from './weekly-task-state';

export type WeeklyReturnNotes = Readonly<
  Record<
    string,
    Readonly<{
      noteId: string;
      revision: WeeklyOperation & { generation?: number };
      reason: string;
    }>
  >
>;

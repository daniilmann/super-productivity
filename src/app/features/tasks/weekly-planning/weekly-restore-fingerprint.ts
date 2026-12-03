import type { Task } from '../task.model';

// TASK records are JSON data. Persisted optional keys with undefined values are omitted.
export const restoreTaskFingerprint = (task: Task | undefined): string | null =>
  task
    ? JSON.stringify(task, (_key, value: unknown): unknown => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        const record = value as Record<string, unknown>;
        return Object.fromEntries(
          Object.keys(record)
            .sort()
            .map((key) => [key, record[key]]),
        );
      })
    : null;

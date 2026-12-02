export const getReminderButtons = (container: HTMLElement | null): HTMLButtonElement[] =>
  Array.from(container?.querySelectorAll('button') ?? []).filter(
    (button) => !button.disabled && button.offsetWidth > 0,
  );

export const getReminderFocusAfterRemoval = (
  host: HTMLElement,
  taskId: string,
  liveIds: readonly string[],
): ((currentIds: string[]) => void) | undefined => {
  const getRows = (ids: readonly string[]): HTMLElement[] =>
    Array.from(host.querySelectorAll<HTMLElement>('.task')).filter((row) =>
      ids.includes(row.dataset['id'] ?? ''),
    );
  const liveRows = getRows(liveIds);
  const index = liveRows.findIndex((row) => row.dataset['id'] === taskId);
  if (index < 0) return undefined;
  const row = liveRows[index];
  const active = document.activeElement;
  const snooze = row.querySelector('button[aria-haspopup="menu"]');
  const buttons = getReminderButtons(row);
  const targetButton = buttons.findIndex(
    (button) => button === (row.contains(active) ? active : snooze),
  );
  const nextRow =
    liveRows.at(index + 1) ?? (index > 0 ? liveRows.at(index - 1) : undefined);
  const nextId = nextRow?.dataset['id'];
  return (currentIds) => {
    const remaining = getRows(currentIds);
    const next =
      remaining.find((candidate) => candidate.dataset['id'] === nextId) ??
      remaining.at(0);
    const nextButtons = getReminderButtons(next ?? null);
    const button =
      (targetButton >= 0 ? nextButtons.at(targetButton) : undefined) ??
      nextButtons.at(0) ??
      getReminderButtons(host.querySelector('.wrap-buttons')).at(0);
    button?.focus();
  };
};

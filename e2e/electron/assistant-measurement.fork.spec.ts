import { expect, type Locator } from '@playwright/test';
import {
  assistant,
  sendInput,
  test,
  type DialogueFixture,
  type MeasurementTrace,
} from './assistant-dialogue-fixture';

const krRef = 'kr:10000000-0000-4000-8000-000000000001';
const input = '🧪 Замер: 12.5; повтор: 18; контроль: 23';
const observation = 'Есть три измерения.';
const values = [12.5, 18, 23];
const proposals = values.map((value) => {
  const literal = String(value);
  const start = input.indexOf(literal);
  return {
    kind: 'kr-measurement',
    krRef,
    quoteRef: { start, end: start + literal.length },
    value,
  };
});

const pending = 'Внесение ожидает подтверждения.';
const ready = 'Готово к внесению.';
const excluded = 'Открыто · исключено из внесения.';
const valueInput = (row: Locator): Locator =>
  row.getByRole('textbox', { name: 'Значение для внесения' });
const choice = (row: Locator): Locator =>
  row.getByRole('checkbox', { name: 'Выбрать для внесения' });
const outcome = (row: Locator): Locator => row.getByRole('status');

interface OpenedMeasurements {
  section: Locator;
  rows: Locator[];
  apply: Locator;
  trace: () => Promise<MeasurementTrace>;
  initial: MeasurementTrace;
  assertSinglePost: () => Promise<void>;
}

const openMeasurements = async (
  dialogue: DialogueFixture,
  count = 3,
): Promise<OpenedMeasurements> => {
  const { app, openC1, readPosts, deliver, inspect } = dialogue;
  const page = await openC1();
  const c1 = assistant(page);
  const expectedPosts: unknown[] = [];
  const trace = (): Promise<MeasurementTrace> =>
    app.evaluate(() => globalThis.assistantDialogueTest.inspectMeasurements());
  const assertSinglePost = async (): Promise<void> => {
    expect(await readPosts()).toEqual(expectedPosts);
    expect(
      (await inspect()).calls.filter(({ command }) => command === 'send'),
    ).toHaveLength(1);
  };

  await sendInput(c1, input, readPosts, expectedPosts);
  await deliver(0, {
    observations: [{ text: observation, sourceRef: krRef }],
    assumptions: [],
    proposals: proposals.slice(0, count),
  });
  await expect(c1.state).toHaveAttribute('data-state', 'sent');
  await expect(c1.turns).toHaveCount(1);
  await expect(c1.turns).toContainText(input);
  await expect(c1.turns.getByTestId('assistant-dialogue-observations')).toContainText(
    observation,
  );

  const section = page.getByRole('region', { name: 'Предложенные измерения' });
  const list = section.getByRole('listitem');
  const apply = section.getByRole('button', { name: 'Внести выбранные', exact: true });
  await expect(section).toBeVisible();
  await expect(list).toHaveCount(count);
  await expect(apply).toBeEnabled();
  const rows = await list.all();
  const [send] = (await inspect()).calls.filter(({ command }) => command === 'send');
  const initial = await trace();
  expect(initial.offered).toEqual(
    proposals.slice(0, count).map(({ quoteRef, value }) =>
      expect.objectContaining({
        proposalId: expect.any(String),
        turnId: send.id,
        krRef,
        quoteRef,
        value,
      }),
    ),
  );
  expect(new Set(initial.offered.map(({ proposalId }) => proposalId)).size).toBe(count);
  expect(initial.confirmations).toEqual([]);
  expect(initial.attempts).toEqual([]);
  expect(initial.journal.map(({ kind }) => kind)).toEqual(Array(count).fill('offered'));

  return { section, rows, apply, trace, initial, assertSinglePost };
};

test.describe('measurement consent in the trusted C1', () => {
  test.use({ withMeasurements: true });

  test('applies the two shown measurements in order after one explicit confirmation', async ({
    dialogue,
  }) => {
    const { rows, apply, trace, initial, assertSinglePost } =
      await openMeasurements(dialogue);
    const [first, second, third] = rows;
    for (const [index, row] of rows.entries()) {
      const literal = String(values[index]);
      await expect(
        row.getByText(`Исходное значение: ${literal}`, { exact: true }),
      ).toBeVisible();
      await row.getByText('Источник измерения', { exact: true }).click();
      await expect(
        row.getByText(`«${literal}» · ${krRef}`, { exact: true }),
      ).toBeVisible();
      await expect(choice(row)).toBeChecked();
      await expect(valueInput(row)).toHaveValue(literal);
      await expect(outcome(row)).toHaveText(ready);
    }

    await valueInput(first).fill('13.25');
    await choice(third).uncheck();
    await expect(
      first.getByText('Исходное значение: 12.5', { exact: true }),
    ).toBeVisible();
    await expect(valueInput(first)).toHaveValue('13.25');
    await expect(valueInput(second)).toHaveValue('18');
    await expect(choice(first)).toBeChecked();
    await expect(choice(second)).toBeChecked();
    await expect(choice(third)).not.toBeChecked();
    await expect(outcome(first)).toHaveText(ready);
    await expect(outcome(second)).toHaveText(ready);
    await expect(outcome(third)).toHaveText(excluded);
    await expect(apply).toBeEnabled();

    const [firstOffer, secondOffer] = initial.offered;
    const expectedRows = [
      { proposalId: firstOffer.proposalId, krRef, approvedValue: '13.25' },
      { proposalId: secondOffer.proposalId, krRef, approvedValue: '18' },
    ];
    const before = await trace();
    expect(before.lastMeasurementPreview).toEqual({
      bindingId: expect.any(String),
      rows: expectedRows,
    });
    expect(before.confirmations).toEqual([]);
    expect(before.attempts).toEqual([]);
    expect(before.journal).toEqual(initial.journal);
    await assertSinglePost();

    await apply.click();
    await expect(outcome(first)).toHaveText(pending);
    await expect(outcome(second)).toHaveText(pending);
    await expect(outcome(third)).toHaveText(excluded);
    await expect(valueInput(first)).toBeDisabled();
    await expect(valueInput(third)).toBeEditable();
    await expect(apply).toBeDisabled();
    await expect
      .poll(async () => (await trace()).journal.filter(({ kind }) => kind === 'decision'))
      .toHaveLength(2);
    await dialogue.manualWrite('34');

    const after = await trace();
    expect(after.confirmations).toEqual([before.lastMeasurementPreview]);
    expect(after.attempts).toEqual(
      expectedRows.map((row) => ({
        ...row,
        scope: before.scope,
        snapshot: before.snapshot,
        attemptId: expect.stringMatching(/^[\da-f-]{36}$/),
      })),
    );
    expect(new Set(after.attempts.map(({ attemptId }) => attemptId)).size).toBe(2);
    expect(after.offered).toEqual(initial.offered);
    expect(after.journal.filter(({ kind }) => kind === 'offered')).toEqual(
      initial.journal,
    );
    const decisions = after.journal.filter(({ kind }) => kind === 'decision');
    const offers = initial.journal.filter((record) => record.kind === 'offered');
    expect(decisions).toHaveLength(2);
    expect(decisions).toEqual(
      expect.arrayContaining(
        expectedRows.map(({ proposalId, approvedValue }) =>
          expect.objectContaining({
            proposalId,
            approvedValue,
            status: 'approved',
            offeredVer: offers.find((record) => record.proposalId === proposalId)?.ver,
          }),
        ),
      ),
    );
    expect(after.reads).toEqual([]);
    await assertSinglePost();
  });

  test('checks the original attempt from visible C1 after losing the confirmation reply', async ({
    dialogue,
  }) => {
    const {
      rows: [row],
      apply,
      trace,
      initial,
      assertSinglePost,
    } = await openMeasurements(dialogue, 1);
    await dialogue.app.evaluate(() => {
      globalThis.assistantDialogueTest.loseNextMeasurementAck();
    });
    await apply.click();
    await expect(outcome(row)).toContainText('Исход внесения неизвестен.');
    await expect(apply).toBeDisabled();
    const unknown = await trace();
    expect(unknown.confirmations).toEqual([initial.lastMeasurementPreview]);
    expect(unknown.attempts).toHaveLength(1);
    expect(unknown.reads).toEqual([]);
    const [{ scope, attemptId, proposalId }] = unknown.attempts;
    expect(attemptId).toMatch(/^[\da-f-]{36}$/);
    expect(proposalId).toBe(initial.offered[0].proposalId);

    await dialogue.manualWrite('35');
    const check = row.getByRole('button', { name: 'Проверить исход', exact: true });
    await expect(check).toBeVisible();
    await check.click();
    await expect(outcome(row)).toHaveText(pending);
    await expect(apply).toBeDisabled();
    const reconciled = await trace();
    expect(reconciled.reads).toEqual([{ scope, attemptId }]);
    expect(reconciled.attempts).toEqual(unknown.attempts);
    expect(reconciled.confirmations).toEqual(unknown.confirmations);
    expect(reconciled.offered).toEqual(initial.offered);
    expect(reconciled.journal).toEqual(unknown.journal);
    await assertSinglePost();
  });

  test('keeps the edited row open when the snapshot changes after preview', async ({
    dialogue,
  }) => {
    const {
      section,
      rows: [row],
      apply,
      trace,
      initial,
      assertSinglePost,
    } = await openMeasurements(dialogue, 1);
    await valueInput(row).fill('13.25');
    await expect(outcome(row)).toHaveText(ready);
    await expect(apply).toBeEnabled();
    const before = await trace();
    await dialogue.app.evaluate(() => {
      globalThis.assistantDialogueTest.changeMeasurementSnapshot();
    });
    expect((await trace()).snapshot.bytes).not.toBe(before.snapshot.bytes);
    await expect(apply).toBeEnabled();

    await apply.click();
    await expect(
      section.getByText('Для открытых измерений нужно актуальное согласие.'),
    ).toBeVisible();
    await expect(valueInput(row)).toHaveValue('13.25');
    await expect(choice(row)).toBeChecked();
    await expect(valueInput(row)).toBeEditable();
    await expect(apply).toBeEnabled();
    const after = await trace();
    expect(after.confirmations).toEqual([before.lastMeasurementPreview]);
    expect(after.lastMeasurementPreview?.bindingId).not.toBe(
      before.lastMeasurementPreview?.bindingId,
    );
    expect(after.lastMeasurementPreview?.rows).toEqual(
      before.lastMeasurementPreview?.rows,
    );
    expect(after.attempts).toEqual([]);
    expect(after.reads).toEqual([]);
    expect(after.offered).toEqual(initial.offered);
    expect(after.journal).toEqual(initial.journal);
    await assertSinglePost();
  });
});

type C1MeasurementChoice = import('./measurement-package').AssistantMeasurementChoice;
type C1MeasurementApi = import('./surface-api').AssistantC1Api;
type C1MeasurementView = import('./assistant-dialogue').AssistantDialogueView;
type C1MeasurementOffer = import('./measurement-package').AssistantVerifiedMeasurement;
type C1MeasurementPreview = import('./measurement-package').AssistantMeasurementPreview;
type C1MeasurementReceipt = import('./measurement-package').AssistantMeasurementReceipt;
type C1ReviewAction = import('./measurement-model').AssistantReviewAction;
type C1Review = import('./measurement-model').AssistantMeasurementReview;

interface C1MeasurementElements {
  section: HTMLElement;
  list: HTMLOListElement;
  message: HTMLElement;
  apply: HTMLButtonElement;
}

interface C1MeasurementControl {
  item: HTMLLIElement;
  include: HTMLInputElement;
  value: HTMLInputElement;
  outcome: HTMLElement;
  check: HTMLButtonElement;
  journal: HTMLButtonElement;
  decisions: C1DecisionButtons;
  review?: C1Review;
  reviewing: boolean;
  receipt?: C1MeasurementReceipt;
  submitted?: 'pending' | 'unknown';
}

const awaitsStatus = (status: C1MeasurementReceipt['status'] | undefined): boolean =>
  status === 'pending' || status === 'committed';

class C1MeasurementList {
  private readonly rows = new Map<string, C1MeasurementControl>();
  private preview?: C1MeasurementPreview;
  private revision = 0;
  private available = false;
  private applying = false;
  private canReview = false;
  private statusPoll?: number;

  constructor(
    private readonly api: C1MeasurementApi,
    private readonly manual: string,
    private readonly elements: C1MeasurementElements,
    private readonly createDecisionButtons: typeof createC1DecisionButtons,
    private readonly updateDecisionButtons: typeof updateC1DecisionButtons,
  ) {
    elements.apply.addEventListener('click', (event) => {
      if (!event.isTrusted || !this.preview || this.applying) {
        return;
      }
      const choices = this.getChoices();
      const { rows } = this.preview;
      if (
        choices.length !== rows.length ||
        !choices.every(
          ({ proposalId, approvedValue }, index) =>
            proposalId === rows[index].proposalId &&
            approvedValue === rows[index].approvedValue,
        )
      ) {
        this.prepare();
        return;
      }
      void this.apply(this.preview);
    });
  }

  render(view: C1MeasurementView): void {
    const { measurements, measurementState, turns } = view;
    const available = measurementState?.available ?? false;
    const canReview = measurementState?.canReview ?? false;
    let changed = available !== this.available || canReview !== this.canReview;
    this.canReview = canReview;
    this.available = available;
    const live = new Set(measurements.map(({ proposalId }) => proposalId));
    for (const [id, row] of this.rows) {
      if (!live.has(id)) {
        row.item.remove();
        this.rows.delete(id);
        changed = true;
      }
    }
    const ownerInput = new Map(turns.map(({ turnId, input }) => [turnId, input]));
    for (const offer of measurements) {
      if (!this.rows.has(offer.proposalId)) {
        const input = ownerInput.get(offer.turnId) ?? '';
        this.addRow(offer, input.slice(offer.quoteRef.start, offer.quoteRef.end));
        changed = true;
      }
    }
    for (const offer of measurements) {
      const row = this.rows.get(offer.proposalId);
      if (row && !row.reviewing && row.review !== offer.review) {
        row.review = offer.review;
        row.include.checked = false;
        changed = true;
      }
    }
    for (const receipt of measurementState?.attempts ?? []) {
      if (!this.rows.get(receipt.proposalId)?.receipt) {
        this.showReceipt(receipt);
      }
    }
    this.elements.section.hidden = this.rows.size === 0;
    this.elements.apply.hidden = !this.available;
    if (changed) {
      this.prepare();
    }
  }

  clearPreview(): void {
    this.revision++;
    this.preview = undefined;
    this.elements.apply.disabled = true;
    this.updateRows();
  }

  prepare(): void {
    this.clearPreview();
    if (!this.available) {
      this.elements.message.textContent = this.rows.size
        ? `Внесение измерений недоступно. ${this.manual}`
        : '';
      return;
    }
    if (this.applying) {
      return;
    }
    const choices = this.getChoices();
    const revision = this.revision;
    this.elements.message.textContent = '';
    void this.api
      .previewMeasurements(choices)
      .catch(() => undefined)
      .then((preview) => {
        if (revision !== this.revision) {
          return;
        }
        this.preview = preview;
        this.elements.apply.disabled = !preview;
        if (choices.length && !preview) {
          this.elements.message.textContent = `Превью измерений недоступно. Проверьте значения и выбор. ${this.manual}`;
        }
        this.updateRows();
      });
  }

  private getChoices(): C1MeasurementChoice[] {
    return [...this.rows].flatMap(([proposalId, row]) =>
      row.include.checked &&
      !row.receipt &&
      !row.submitted &&
      !row.reviewing &&
      (!row.review || row.review === 'reconsidered')
        ? [{ proposalId, approvedValue: row.value.value }]
        : [],
    );
  }

  private addRow(offer: C1MeasurementOffer, quote: string): void {
    const { proposalId, krRef, value } = offer;
    const item = document.createElement('li');
    const original = document.createElement('p');
    original.id = `measurement-source-${proposalId}`;
    original.textContent = `Исходное значение: ${String(value)}`;
    const source = document.createElement('details');
    const sourceLabel = document.createElement('summary');
    sourceLabel.textContent = 'Источник измерения';
    const citation = document.createElement('p');
    citation.className = 'dialogue-text';
    citation.textContent = quote ? `«${quote}» · ${krRef}` : krRef;
    source.append(sourceLabel, citation);

    const includeLabel = document.createElement('label');
    const include = document.createElement('input');
    include.type = 'checkbox';
    include.setAttribute('aria-describedby', original.id);
    include.checked = !offer.recovered && offer.review === undefined;
    includeLabel.append(include, ' Выбрать для внесения');
    const valueLabel = document.createElement('label');
    const approved = document.createElement('input');
    approved.type = 'text';
    approved.setAttribute('aria-describedby', original.id);
    approved.inputMode = 'decimal';
    approved.value = String(value);
    valueLabel.append('Значение для внесения ', approved);

    const outcome = document.createElement('p');
    outcome.setAttribute('role', 'status');
    const check = document.createElement('button');
    check.type = 'button';
    check.textContent = 'Проверить исход';
    check.hidden = true;
    check.addEventListener('click', (event) => {
      if (event.isTrusted) {
        void this.checkStatus(proposalId);
      }
    });
    const journal = document.createElement('button');
    journal.type = 'button';
    journal.textContent = 'Открыть журнал';
    journal.hidden = true;
    journal.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      void this.api
        .openJournal(proposalId)
        .then((opened) => {
          if (!opened)
            this.elements.message.textContent = `Журнал недоступен. ${this.manual}`;
        })
        .catch(() => {
          this.elements.message.textContent = `Журнал недоступен. ${this.manual}`;
        });
    });
    include.addEventListener('change', () => {
      this.prepare();
    });
    approved.addEventListener('input', () => {
      this.prepare();
    });

    const decisions = this.createDecisionButtons((action) => {
      void this.review(proposalId, action);
    });
    item.append(
      original,
      source,
      includeLabel,
      valueLabel,
      outcome,
      ...Object.values(decisions),
      check,
      journal,
    );
    this.elements.list.append(item);
    this.rows.set(proposalId, {
      item,
      include,
      value: approved,
      outcome,
      check,
      journal,
      decisions,
      review: offer.review,
      reviewing: false,
    });
  }

  private updateRows(): void {
    const ready = new Set(this.preview?.rows.map(({ proposalId }) => proposalId));
    for (const [proposalId, row] of this.rows) {
      const status = row.receipt?.status ?? row.submitted;
      const open = !row.review || row.review === 'reconsidered';
      const unlocked =
        this.available && !this.applying && !status && !row.reviewing && open;
      const decision = this.updateDecisionButtons(
        row.decisions,
        row.review,
        row.reviewing,
        this.canReview && !this.applying && !status,
      );
      row.include.disabled = !unlocked;
      row.value.disabled = !unlocked;
      row.check.hidden = !awaitsStatus(status) && status !== 'unknown';
      row.journal.hidden = !status && row.review === undefined;
      if (decision) {
        row.outcome.textContent = decision;
      } else if (status === 'pending') {
        row.outcome.textContent = 'Внесение ожидает подтверждения.';
      } else if (status === 'committed') {
        row.outcome.textContent = row.receipt?.saved
          ? 'Сохранено.'
          : 'Записано, ждём синхронизацию.';
      } else if (status === 'failed') {
        row.outcome.textContent = `Измерение не внесено. ${this.manual}`;
      } else if (status === 'unknown') {
        row.outcome.textContent = `Исход внесения неизвестен. ${this.manual}`;
      } else if (ready.has(proposalId)) {
        row.outcome.textContent = 'Готово к внесению.';
      } else {
        row.outcome.textContent = row.include.checked
          ? 'Открыто.'
          : 'Открыто · исключено из внесения.';
      }
    }
  }

  private async review(proposalId: string, action: C1ReviewAction): Promise<void> {
    const row = this.rows.get(proposalId);
    if (!row || row.reviewing || this.applying) return;
    row.reviewing = true;
    const hadFocus = document.activeElement === row.decisions[action];
    this.clearPreview();
    const result = await this.api
      .reviewMeasurement(proposalId, action)
      .catch(() => 'unknown' as const);
    if (this.rows.get(proposalId) !== row) return;
    row.reviewing = false;
    if (result) {
      row.review = result;
      row.include.checked = false;
    }
    this.prepare();
    if (!result) {
      row.outcome.textContent =
        'Не удалось подтвердить действие. Проверьте текущее состояние.';
    }
    if (hadFocus && document.activeElement === document.body) {
      const next =
        result === 'reconsidered'
          ? row.include
          : result === 'deferred'
            ? row.decisions.reconsider
            : result
              ? row.journal
              : row.decisions[action];
      next.focus();
    }
  }

  private showReceipt(receipt: C1MeasurementReceipt): void {
    const row = this.rows.get(receipt.proposalId);
    if (row) {
      row.receipt = receipt;
      row.submitted = undefined;
      if (awaitsStatus(receipt.status)) this.pollStatus();
    }
  }

  private pollStatus(): void {
    if (this.statusPoll !== undefined) return;
    this.statusPoll = window.setTimeout(() => {
      this.statusPoll = undefined;
      for (const [proposalId, row] of this.rows) {
        if (awaitsStatus(row.receipt?.status) && !row.check.disabled) {
          void this.checkStatus(proposalId);
        }
      }
    }, 800);
  }

  private async apply(preview: C1MeasurementPreview): Promise<void> {
    this.applying = true;
    for (const { proposalId } of preview.rows) {
      const row = this.rows.get(proposalId);
      if (row) {
        row.submitted = 'pending';
      }
    }
    this.clearPreview();
    let result: C1MeasurementReceipt[] | undefined;
    let lostReply = false;
    try {
      result = await this.api.applyMeasurements(preview);
    } catch {
      lostReply = true;
    } finally {
      this.applying = false;
    }

    for (const { proposalId } of preview.rows) {
      const row = this.rows.get(proposalId);
      if (row) {
        row.submitted = row.receipt || !lostReply ? undefined : 'unknown';
      }
    }
    for (const receipt of result ?? []) {
      this.showReceipt(receipt);
    }
    this.prepare();
    if (!lostReply && result?.length !== preview.rows.length) {
      this.elements.message.textContent =
        'Для открытых измерений нужно актуальное согласие.';
    }
  }

  private async checkStatus(proposalId: string): Promise<void> {
    const row = this.rows.get(proposalId);
    if (!row) {
      return;
    }
    row.check.disabled = true;
    try {
      const known =
        row.receipt ??
        (await this.api.dialogue())?.measurementState?.attempts.find(
          (receipt) => receipt.proposalId === proposalId,
        );
      if (known) {
        const result = await this.api.measurementStatus(known.attemptId);
        this.showReceipt(result ?? { ...known, status: 'unknown' });
      } else if (!row.receipt) {
        row.submitted = 'unknown';
      }
    } catch {
      if (row.receipt) {
        row.receipt = { ...row.receipt, status: 'unknown' };
      } else {
        row.submitted = 'unknown';
      }
    } finally {
      row.check.disabled = false;
      this.updateRows();
    }
  }
}

const c1DialoguePresentation = {
  MeasurementList: C1MeasurementList,
};
type C1DialogueWindow = Window & { c1DialogueView?: typeof c1DialoguePresentation };

(window as C1DialogueWindow).c1DialogueView = c1DialoguePresentation;

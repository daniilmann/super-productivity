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
  template: HTMLTemplateElement;
  message: HTMLElement;
  apply: HTMLButtonElement;
}

interface C1MeasurementControl {
  item: HTMLLIElement;
  include: HTMLInputElement;
  value: HTMLInputElement;
  outcome: HTMLElement;
  fields: HTMLElement[];
  check: HTMLButtonElement;
  journal: HTMLButtonElement;
  decisions: C1DecisionButtons;
  review?: C1Review;
  reviewing: boolean;
  reconsiderBlocked: boolean;
  retryFromCard?: boolean;
  receipt?: C1MeasurementReceipt;
  submitted?: 'pending' | 'unknown';
}

const awaitsStatus = (status: C1MeasurementReceipt['status'] | undefined): boolean =>
  status === 'pending' || status === 'committed';

const rowElement = (root: ParentNode, selector: string): HTMLElement => {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) throw new Error('Missing C1 measurement element');
  return element;
};

class C1MeasurementList {
  private readonly rows = new Map<string, C1MeasurementControl>();
  private preview?: C1MeasurementPreview;
  private revision = 0;
  private available = false;
  private applying = false;
  private canReview = false;
  private writeEnabled = true;
  private detached = false;
  private statusPoll?: number;

  constructor(
    private readonly api: C1MeasurementApi,
    private readonly manual: string,
    private readonly elements: C1MeasurementElements,
    private readonly createDecisionButtons: typeof createC1DecisionButtons,
    private readonly updateDecisionButtons: typeof updateC1DecisionButtons,
    private readonly outcome: typeof c1MeasurementOutcome,
    private readonly focusDecision: typeof focusC1Decision,
  ) {
    elements.apply.addEventListener('click', (event) => {
      if (!event.isTrusted || !this.preview || this.applying) return;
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
      if (!row || row.reviewing) continue;
      if (row.review !== offer.review) {
        row.review = offer.review;
        row.include.checked = false;
        changed = true;
      }
      if (row.reconsiderBlocked !== !!offer.reconsiderBlocked) {
        row.reconsiderBlocked = !!offer.reconsiderBlocked;
        changed = true;
      }
    }
    for (const receipt of measurementState?.attempts ?? []) {
      const row = this.rows.get(receipt.proposalId);
      if (row && (!row.receipt || row.receipt.status === 'unknown')) {
        this.showReceipt(receipt);
        changed = true;
      }
    }
    if (changed) {
      this.prepare();
    }
  }

  setWriteEnabled(enabled: boolean): void {
    this.writeEnabled = enabled;
    this.prepare();
  }

  detachSelection(): void {
    this.detached = true;
    this.setWriteEnabled(false);
  }

  clearPreview(): void {
    this.revision++;
    this.preview = undefined;
    this.elements.apply.disabled = true;
    this.updateRows();
  }

  prepare(): void {
    this.clearPreview();
    if (!this.available || !this.writeEnabled) {
      this.elements.message.textContent =
        this.writeEnabled && this.rows.size
          ? `Внесение измерений недоступно. ${this.manual}`
          : '';
      return;
    }
    if (this.applying) return;
    const choices = this.getChoices();
    const revision = this.revision;
    this.elements.message.textContent = '';
    void this.api
      .previewMeasurements(choices)
      .catch(() => undefined)
      .then((preview) => {
        if (revision !== this.revision) return;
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
    const fragment = this.elements.template.content.cloneNode(true) as DocumentFragment;
    const item = rowElement(fragment, 'li') as HTMLLIElement;
    const original = rowElement(item, '[data-original]');
    const citation = rowElement(item, '[data-source]');
    const include = rowElement(item, 'input[type="checkbox"]') as HTMLInputElement;
    const approved = rowElement(item, 'input[type="text"]') as HTMLInputElement;
    const outcome = rowElement(item, '[role="status"]');
    const check = rowElement(item, '[data-check]') as HTMLButtonElement;
    const journal = rowElement(item, '[data-journal]') as HTMLButtonElement;
    item.dataset.proposalId = proposalId;
    original.id = `measurement-source-${proposalId}`;
    original.textContent = `Исходное значение: ${String(value)}`;
    citation.textContent = quote ? `«${quote}» · ${krRef}` : krRef;
    include.setAttribute('aria-describedby', original.id);
    include.checked = !offer.recovered && offer.review === undefined;
    approved.setAttribute('aria-describedby', original.id);
    approved.value = String(value);
    check.addEventListener('click', (event) => {
      if (event.isTrusted) {
        void (this.rows.get(proposalId)?.review === 'unknown'
          ? this.checkDecision(proposalId)
          : this.checkStatus(proposalId));
      }
    });
    journal.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      void this.api
        .openJournal(proposalId)
        .catch(() => false)
        .then((opened) => {
          if (!opened)
            this.elements.message.textContent = `Журнал недоступен. ${this.manual}`;
        });
    });
    const prepare = (): void => {
      this.prepare();
    };
    include.addEventListener('change', prepare);
    approved.addEventListener('input', prepare);

    const decisions = this.createDecisionButtons((action) => {
      void this.review(proposalId, action);
    });
    rowElement(item, '[data-decisions]').append(...Object.values(decisions));
    this.elements.list.append(item);
    this.rows.set(proposalId, {
      item,
      include,
      value: approved,
      outcome,
      fields: Array.from(item.querySelectorAll<HTMLElement>('[data-input]')),
      check,
      journal,
      decisions,
      review: offer.review,
      reviewing: false,
      reconsiderBlocked: !!offer.reconsiderBlocked,
    });
  }

  private updateRows(): void {
    const ready = new Set(this.preview?.rows.map(({ proposalId }) => proposalId));
    this.elements.apply.hidden = !this.available || !this.writeEnabled;
    for (const [proposalId, row] of this.rows) {
      const status = row.receipt?.status ?? row.submitted;
      const open = !row.review || row.review === 'reconsidered';
      const unlocked =
        this.writeEnabled &&
        this.available &&
        !this.applying &&
        !status &&
        !row.reviewing &&
        open;
      const decision = this.updateDecisionButtons(
        row.decisions,
        row.review,
        row.reviewing,
        this.writeEnabled && this.canReview && !this.applying && !status,
        row.reconsiderBlocked,
      );
      row.include.disabled = !unlocked;
      row.value.disabled = !unlocked;
      const decisionUnknown = row.review === 'unknown';
      const hasOutcome = !!status || !!row.review || row.reviewing;
      row.item.hidden = this.detached && !hasOutcome;
      for (const field of row.fields) field.hidden = this.detached;
      row.check.textContent = decisionUnknown ? 'Проверить' : 'Проверить исход';
      row.check.hidden =
        !decisionUnknown &&
        (row.receipt?.saved || (!awaitsStatus(status) && status !== 'unknown'));
      row.journal.hidden = !status && row.review === undefined;
      row.outcome.textContent = this.outcome(
        row,
        decision,
        status,
        ready.has(proposalId),
        this.manual,
      );
    }
    this.elements.section.hidden = ![...this.rows.values()].some(
      ({ item }) => !item.hidden,
    );
  }

  private async review(proposalId: string, action: C1ReviewAction): Promise<void> {
    const row = this.rows.get(proposalId);
    if (!row || !this.writeEnabled || row.reviewing || this.applying) return;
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
    if (hadFocus && document.activeElement === document.body)
      this.focusDecision(row, action, result, this.writeEnabled);
  }

  private async checkDecision(proposalId: string): Promise<void> {
    const row = this.rows.get(proposalId);
    if (!row || row.check.disabled) return;
    const hadFocus = document.activeElement === row.check;
    row.check.disabled = true;
    const result = await this.api
      .checkMeasurementDecision(proposalId)
      .catch(() => undefined);
    row.check.disabled = false;
    if (result === 'rejected' || result === 'deferred') row.review = result;
    else row.retryFromCard = result === undefined;
    this.updateRows();
    if (hadFocus && document.activeElement === document.body)
      (row.check.hidden ? row.journal : row.check).focus();
  }

  private showReceipt(receipt: C1MeasurementReceipt): void {
    const row = this.rows.get(receipt.proposalId);
    if (row) {
      row.receipt = receipt;
      row.submitted = undefined;
      if (!receipt.saved && awaitsStatus(receipt.status)) this.pollStatus();
    }
  }

  private pollStatus(): void {
    if (this.statusPoll !== undefined) return;
    this.statusPoll = window.setTimeout(() => {
      this.statusPoll = undefined;
      for (const [proposalId, row] of this.rows) {
        if (
          !row.receipt?.saved &&
          awaitsStatus(row.receipt?.status) &&
          !row.check.disabled
        ) {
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
    if (!row) return;
    row.check.disabled = true;
    try {
      const known =
        row.receipt ??
        (await this.api.dialogue())?.measurementState?.attempts.find(
          (receipt) => receipt.proposalId === proposalId,
        );
      if (known) {
        const result = await this.api.measurementStatus(known.attemptId);
        this.showReceipt(result ?? known);
      } else if (!row.receipt) {
        row.submitted = 'unknown';
      }
    } catch {
      if (!row.receipt) row.submitted = 'unknown';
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

type C1MeasurementChoice = import('./measurement-package').AssistantMeasurementChoice;
type C1MeasurementApi = import('./surface-api').AssistantC1Api;
type C1MeasurementView = import('./assistant-dialogue').AssistantDialogueView;
type C1MeasurementOffer = import('./measurement-package').AssistantVerifiedMeasurement;
type C1MeasurementPreview = import('./measurement-package').AssistantMeasurementPreview;
type C1MeasurementReceipt = import('./measurement-package').AssistantMeasurementReceipt;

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
  private statusPoll?: number;

  constructor(
    private readonly api: C1MeasurementApi,
    private readonly manual: string,
    private readonly elements: C1MeasurementElements,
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
    let changed = available !== this.available;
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
      row.include.checked && !row.receipt && !row.submitted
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
    citation.textContent = `«${quote}» · ${krRef}`;
    source.append(sourceLabel, citation);

    const includeLabel = document.createElement('label');
    const include = document.createElement('input');
    include.type = 'checkbox';
    include.setAttribute('aria-describedby', original.id);
    include.checked = true;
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

    item.append(original, source, includeLabel, valueLabel, outcome, check, journal);
    this.elements.list.append(item);
    this.rows.set(proposalId, {
      item,
      include,
      value: approved,
      outcome,
      check,
      journal,
    });
  }

  private updateRows(): void {
    const ready = new Set(this.preview?.rows.map(({ proposalId }) => proposalId));
    for (const [proposalId, row] of this.rows) {
      const status = row.receipt?.status ?? row.submitted;
      const unlocked = this.available && !this.applying && !status;
      row.include.disabled = !unlocked;
      row.value.disabled = !unlocked;
      row.check.hidden = !awaitsStatus(status) && status !== 'unknown';
      row.journal.hidden = !status;
      if (status === 'pending') {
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

const renderC1Text = (tag: 'p' | 'li', text: string): HTMLElement => {
  const element = document.createElement(tag);
  element.className = 'dialogue-text';
  element.textContent = text;
  return element;
};

const renderC1Turns = (
  { turns, measurementState }: C1MeasurementView,
  container: HTMLElement,
): void => {
  const articles = turns.map(({ turnId, input, response }) => {
    const article = document.createElement('article');
    article.dataset.testid = 'assistant-dialogue-turn';
    article.append(renderC1Text('p', input));
    if (!response) {
      return article;
    }
    const observations = document.createElement('ul');
    observations.dataset.testid = 'assistant-dialogue-observations';
    observations.setAttribute('aria-label', 'Наблюдения');
    for (const [index, { text, sourceRef }] of response.observations.entries()) {
      const item = renderC1Text('li', text);
      const citation = document.createElement('span');
      citation.id = `source-${turnId}-${String(index)}`;
      citation.hidden = true;
      citation.textContent = ` ${sourceRef}`;
      const link = document.createElement('a');
      link.href = `#${citation.id}`;
      link.textContent = 'Источник';
      link.dataset.sourceRef = sourceRef;
      link.setAttribute('aria-controls', citation.id);
      link.setAttribute('aria-expanded', 'false');
      link.addEventListener('click', (event) => {
        event.preventDefault();
        citation.hidden = !citation.hidden;
        link.setAttribute('aria-expanded', String(!citation.hidden));
      });
      item.append(' ', link, citation);
      observations.append(item);
    }
    const assumptions = document.createElement('ul');
    assumptions.dataset.testid = 'assistant-dialogue-assumptions';
    assumptions.setAttribute('aria-label', 'Предположения');
    for (const { text } of response.assumptions) {
      assumptions.append(renderC1Text('li', text));
    }
    if (observations.childElementCount) {
      article.append(observations);
    }
    if (assumptions.childElementCount) {
      article.append(assumptions);
    }
    for (const { krRef, value } of measurementState ? [] : response.proposals) {
      const proposal = renderC1Text('p', `Предложенное измерение · ${String(value)}`);
      proposal.dataset.testid = 'assistant-dialogue-proposal';
      proposal.dataset.krRef = krRef;
      article.append(proposal);
    }
    return article;
  });
  container.replaceChildren(...articles);
};

const c1DialoguePresentation = {
  MeasurementList: C1MeasurementList,
  renderTurns: renderC1Turns,
};
type C1DialogueWindow = Window & { c1DialogueView?: typeof c1DialoguePresentation };

(window as C1DialogueWindow).c1DialogueView = c1DialoguePresentation;

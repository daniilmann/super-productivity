import { inject, Injectable } from '@angular/core';
import type { KrHostEnvelope } from '../../../electron/assistant-exchange/kr-host-protocol';
import type { KrProjectionPreload } from '../../../electron/assistant-exchange/kr-projection-protocol';
import { AssistantKrAuthenticatedReadService } from './assistant-kr-authenticated-read.service';
import { AssistantKrJournalHostService } from './assistant-kr-journal-host.service';
import { createKrEvidenceHost } from './assistant-kr-evidence-host';
import { bindKrSessionAuthority } from './assistant-kr-session-authority';
import { AssistantKrReadbackService } from './assistant-kr-readback.service';
import type { KrReadAuthorityPort } from './assistant-kr-readback-ports';
import type { KrLine } from '../../../electron/assistant-exchange/kr-host-protocol';

interface DisplayRead {
  id: string;
  revision: string;
  line: KrLine;
  authority: KrReadAuthorityPort;
  isCurrent(): boolean;
  evidence: ReturnType<typeof createKrEvidenceHost>;
  close(): void;
}

@Injectable({ providedIn: 'root' })
export class AssistantKrDisplayHost {
  private readonly _reader = inject(AssistantKrAuthenticatedReadService);
  private readonly _journal = inject(AssistantKrJournalHostService);
  private readonly _readback = inject(AssistantKrReadbackService);
  private _opening?: string;
  private _revision = 0;
  private _read?: DisplayRead;

  async receive({ documentId, deadline, command }: KrHostEnvelope): Promise<unknown> {
    if (command.operation === 'closeRead') {
      if (this._opening === documentId) this._opening = undefined;
      if (this._read?.id === documentId) this._read.close();
      return true;
    }
    if (Date.now() >= deadline) return undefined;
    if (command.operation === 'openRead') {
      this._read?.close();
      this._opening = documentId;
      const { line, authority } = command;
      const bound = await this._reader.bind(line);
      if (!bound || this._opening !== documentId || Date.now() >= deadline) return false;
      this._opening = undefined;
      const revision = String(++this._revision);
      const close = (): void => {
        if (this._read !== read) return;
        this._read = undefined;
        stopWatching();
      };
      const invalidate = (): void => {
        close();
        const { plannerAssistantKrProjection } = window as Window & {
          plannerAssistantKrProjection?: KrProjectionPreload;
        };
        plannerAssistantKrProjection?.sourceChanged(documentId);
      };
      const source = this._reader.watchDisplaySource(invalidate);
      const binding = bindKrSessionAuthority(
        line,
        authority,
        () => this._read === read && bound() && source.isCurrent(),
      );
      const read: DisplayRead = {
        id: documentId,
        revision,
        line,
        ...binding,
        evidence: createKrEvidenceHost(
          this._reader,
          line,
          binding.authority,
          binding.isCurrent,
        ),
        close,
      };
      const stopWatching = (): void => {
        source.close();
      };
      this._read = read;
      return read.isCurrent();
    }
    const read = this._read;
    if (!read || read.id !== documentId) return undefined;
    const isLive = (): boolean => read.isCurrent() && Date.now() < deadline;
    if (!isLive()) return undefined;
    switch (command.operation) {
      case 'readRevision':
        return read.revision;
      case 'observe':
        return read.evidence.observe(isLive);
      case 'checkObservation':
        return read.evidence.check(command.observationId, isLive);
      case 'readDecision':
        return this._journal.readDecision(
          read.line,
          read.authority,
          command.expected,
          isLive,
        );
      case 'confirmRead':
        return this._readback.confirmDisplay(
          command.attemptId,
          read.line,
          isLive,
          read.authority,
        );
      default:
        return undefined;
    }
  }

  handles({ command, documentId }: KrHostEnvelope): boolean {
    return (
      command.operation === 'openRead' ||
      command.operation === 'closeRead' ||
      this._opening === documentId ||
      this._read?.id === documentId
    );
  }
}

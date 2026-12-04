type Reconcile = (stillOldArea: () => boolean) => Promise<boolean>;

interface LocalAppendReservation {
  areaId: string;
  settled: Promise<boolean>;
  reconcile: Reconcile;
}

export class JournalProfileAppends {
  private readonly _pending = new Set<LocalAppendReservation>();

  get hasPending(): boolean {
    return this._pending.size !== 0;
  }

  reserve(areaId: string, settled: Promise<boolean>, reconcile: Reconcile): void {
    const reservation = { areaId, settled: settled.catch(() => false), reconcile };
    this._pending.add(reservation);
    void reservation.settled.then((proven) => {
      if (proven) this._pending.delete(reservation);
    });
  }

  async settle(canReconcile: (areaId: string) => boolean): Promise<boolean> {
    const reservations = [...this._pending];
    // Wait outside OPERATION_LOG so append effects can take it to finish.
    await Promise.all(reservations.map(({ settled }) => settled));
    for (const reservation of reservations) {
      if (!this._pending.has(reservation)) continue;
      const stillOldArea = (): boolean => canReconcile(reservation.areaId);
      if (!stillOldArea()) return false;
      const proven = await reservation.reconcile(stillOldArea);
      if (!stillOldArea()) return false;
      if (proven) this._pending.delete(reservation);
    }
    return !this.hasPending;
  }
}

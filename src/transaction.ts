import type FieldActionBase from './actions/field-action-base';
import type { FieldBase } from './field-base';
import { committed } from './plugins';

/**
 * A transaction is the unit in which an observer sees a change. Every mutating operation runs inside one: if the
 * caller has not opened one, the operation is its own transaction, so a single write is atomic without any action
 * at the call site.
 *
 * Writes are applied to the element immediately; only the announcement is deferred. At commit the net changes are
 * compared against the state the elements last announced and each is announced once, so a value that goes
 * A -> B -> A within one transaction is not announced. Validators run while the transaction is open, because the
 * commit announces their result; every other action fires at commit.
 *
 * A transaction cannot span an await: transaction() throws when the callback returns a thenable. Two overlapping
 * transactions therefore cannot exist, and an asynchronous validator that settles later opens its own transaction.
 */

/** the slots of one element as they were when the transaction first modified it */
export type TxSnapshot = Record<string, any>;

/** a ListItemAddedAction or ListItemRemovedAction waiting for the commit that will emit it */
export interface TxStructuralEvent {
  actionClass: (abstract new (...args: any[]) => FieldActionBase) & { classIdentifier: symbol };
  item: any;
  index: number;
}

/**
 * The protocol a transaction uses to call its participants. The members are symbol-keyed, so a consumer cannot
 * reach them by name or collide with them, and they are on the prototype, so a walk over an element's own keys
 * does not find them. See the comment above `Omitted` in element-state.ts.
 */
export const TxCapture = Symbol('Transaction.capture');
/** whether the element is not sent at all, read without tracking */
export const SentNowhere = Symbol('FieldBase.sentNowhere');
export const TxRestore = Symbol('Transaction.restore');
export const TxAnnounceValue = Symbol('Transaction.announceValue');
export const TxSettleValidity = Symbol('Transaction.settleValidity');
export const TxAnnounceFlags = Symbol('Transaction.announceFlags');

interface TxParticipantElement {
  readonly parent: FieldBase | undefined;
  [TxCapture](): TxSnapshot;
  [TxRestore](snapshot: TxSnapshot): void;
  [TxAnnounceValue](tx: Transaction, dirty: boolean, force: boolean, structural?: TxStructuralEvent[]): void;
  [TxSettleValidity](tx: Transaction): void;
  [TxAnnounceFlags](): void;
}

/** FieldBase declares these members as protected, which keeps them out of the documented API */
function hooks(element: FieldBase): TxParticipantElement {
  return element as unknown as TxParticipantElement;
}

interface Participant {
  element: FieldBase;
  /** the element's state before the transaction, captured the first time the transaction modified the element */
  snapshot?: TxSnapshot;
  /** the commit determines whether this element's value changed and announces it if it did */
  valueDirty: boolean;
  /** the caller has established that the value changed, so the commit announces it without comparing */
  forceValue: boolean;
  /** the commit recomputes this element's validity and announces a change of it */
  validityDirty: boolean;
  /** the commit announces the net change of this element's access, enabled and visibility */
  flagsDirty: boolean;
  structural?: TxStructuralEvent[];
  /** the pass whose buckets hold this entry, the depth of its bucket and its index there */
  queuedPass?: number;
  queuedDepth?: number;
  queuedAt?: number;
}

/** the announcement passes in the order the commit runs them; an enrolment is of the kind of pass that handles it */
const FLAGS = 0;
const VALUE = 1;
const VALIDITY = 2;
type PassKind = typeof FLAGS | typeof VALUE | typeof VALIDITY;

/** the number of containers above an element; the commit announces the deepest first */
function depthOf(element: FieldBase): number {
  let depth = 0;
  let ancestor = element.parent;
  while (ancestor) {
    depth++;
    ancestor = ancestor.parent;
  }
  return depth;
}

export class Transaction {
  private readonly participants = new Map<FieldBase, Participant>();

  /** what a rollback restores beyond the state slots, newest last */
  private readonly undo: (() => void)[] = [];

  /** work the commit runs after the change is complete, in registration order */
  private readonly settled: (() => void)[] = [];

  /** true once the transaction has been rolled back; a run started inside it then announces nothing */
  private unwound = false;

  /** the depth the current announcement pass is processing, -1 while no pass runs */
  private passDepth = -1;

  /** set when, during a pass, an element is enrolled at or below the depth being processed */
  private restartPass = false;

  /** the number of passes that have built buckets; identifies the pass an entry is queued in */
  private passCount = 0;

  /** the kind of the running pass and the index, in the bucket being processed, of the entry being visited */
  private passKind: PassKind = FLAGS;
  private passIndex = -1;

  /** set once the running pass has an enrolment its buckets do not hold; every later restart condition restarts */
  private passStale = false;

  /** set when an enrolment during the current visit did not restart the pass because the pass already holds it */
  private visitSkipped = false;

  /** true for a transaction that was rolled back */
  get rolledBack(): boolean {
    return this.unwound;
  }

  private participant(element: FieldBase): Participant {
    let entry = this.participants.get(element);
    if (!entry) {
      entry = { element, valueDirty: false, forceValue: false, validityDirty: false, flagsDirty: false };
      this.participants.set(element, entry);
    }
    return entry;
  }

  /**
   * Records the state of an element the first time the transaction modifies it. The snapshot contains all of the
   * mutable state, not only the part being written: a partial restore would leave the element in a state the form
   * never had.
   *
   * Recording cannot be switched off: an operation that can half-apply is what a transaction prevents, and the bulk
   * paths an opt-out would serve are where a half-applied state does the most damage.
   */
  touch(element: FieldBase): void {
    const entry = this.participant(element);
    if (!entry.snapshot) entry.snapshot = hooks(element)[TxCapture]();
  }

  /** Enrols an element whose value the commit announces. `force` skips the comparison. */
  markValueChanged(element: FieldBase, force: boolean): void {
    const entry = this.participant(element);
    entry.valueDirty = true;
    if (force) entry.forceValue = true;
    this.noteDepth(entry, VALUE);
  }

  /** Enrols an element whose access or visibility changed; the commit announces the net change. */
  markFlagsDirty(element: FieldBase): void {
    const entry = this.participant(element);
    entry.flagsDirty = true;
    this.noteDepth(entry, FLAGS);
  }

  /** Enrols an element whose validity the commit recomputes. */
  markValidityDirty(element: FieldBase): void {
    const entry = this.participant(element);
    entry.validityDirty = true;
    this.noteDepth(entry, VALIDITY);
  }

  /**
   * Queues an event that describes an operation, not a state. Added and removed items have no net result over a
   * transaction, so they are neither compared nor merged: the commit emits them in the order they happened.
   */
  recordStructural(element: FieldBase, event: TxStructuralEvent): void {
    const entry = this.participant(element);
    (entry.structural ??= []).push(event);
    this.noteDepth(entry, VALUE);
  }

  /** True if the commit has a pending value announcement for this element. */
  willAnnounceValue(element: FieldBase): boolean {
    return this.participants.get(element)?.valueDirty ?? false;
  }

  /**
   * Registers an undo step for state outside the element's state slots. The snapshot covers the slots, which is
   * everything a regular write modifies; an operation that replaces anything else registers its own undo here, so
   * the snapshot does not have to include it.
   */
  whenRolledBack(work: () => void): void {
    this.undo.push(work);
  }

  /**
   * Registers work that runs after the transaction commits, and not at all if it is rolled back. An operation uses
   * it to defer a step that cannot be undone (for example, cancelling work in flight) until its change is
   * committed. The work runs after the transaction is closed, so a write it makes opens a transaction of its own.
   */
  whenCommitted(work: () => void): void {
    this.settled.push(work);
  }

  /**
   * Records that an element at or below the depth of the running pass has been enrolled. The pass then stops and
   * restarts over the pending entries, so the new element is processed before the containers above it: an element
   * a handler writes is announced before the container whose composed value includes that write. The depth is
   * computed only while a pass runs; outside a pass it has no effect.
   *
   * An enrolment the running pass already holds does not restart it, because a restarted pass would visit the same
   * entries in the same order: work for a later pass, or an entry queued in this pass and not visited yet. Once the
   * pass has an enrolment its buckets do not hold, a restart would include it, so every restart condition restarts.
   */
  private noteDepth(entry: Participant, kind: PassKind): void {
    if (this.passDepth < 0) return;
    const depth = depthOf(entry.element);
    const atOrBelow = depth >= this.passDepth;
    if (!this.passStale && this.holds(entry, kind, depth)) {
      if (atOrBelow) this.visitSkipped = true;
      return;
    }
    if (atOrBelow || this.visitSkipped) this.restartPass = true;
    else this.passStale = true;
  }

  /** true if the running pass visits the entry for this enrolment without being restarted */
  private holds(entry: Participant, kind: PassKind, depth: number): boolean {
    if (kind !== this.passKind) return kind > this.passKind;
    if (entry.queuedPass !== this.passCount || entry.queuedDepth !== depth) return false;
    return depth < this.passDepth || entry.queuedAt! > this.passIndex;
  }

  /**
   * Restores every element the transaction modified to its state before the transaction. Nothing is announced, so
   * an observer sees no change. A rollback does not undo side effects, such as a server call a handler made during
   * the transaction.
   */
  rollback(): void {
    this.unwound = true;
    const entries = [...this.participants.values()].reverse();
    entries.forEach((entry) => {
      if (entry.snapshot) hooks(entry.element)[TxRestore](entry.snapshot);
    });
    this.participants.clear();
    // newest first, so an element written twice ends in the state before the earlier write
    for (let index = this.undo.length - 1; index >= 0; index--) this.undo[index]();
    this.undo.length = 0;
    // the change was not committed, so the work registered with whenCommitted does not run
    this.settled.length = 0;
  }

  /**
   * Announces the transaction's changes: access, enabled and visibility first, then values, then validity, because
   * a container's validators run with its value announcement and the validity pass reports their result. Every pass
   * runs deepest first (field, then row, then list), the order in which the change propagates.
   *
   * A handler may write while the commit runs; its writes join this transaction, so the passes repeat until nothing
   * is dirty.
   */
  commit(): void {
    for (;;) {
      if (this.announceFlags()) continue;
      if (this.announceValues()) continue;
      if (this.settleValidity()) continue;
      break;
    }
  }

  /**
   * Runs the work registered with whenCommitted, then the `onCommit` hooks. It is called after the transaction is
   * closed, so a write made here opens a transaction of its own and is announced, and an exception does not roll
   * back the committed change. Every step runs; the first exception thrown is rethrown after the last one.
   */
  settle(): void {
    let failed = false;
    let failure: unknown;
    const attempt = (work: () => void) => {
      try {
        work();
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    };
    for (let index = 0; index < this.settled.length; index++) attempt(this.settled[index]);
    this.settled.length = 0;
    attempt(committed);
    if (failed) throw failure;
  }

  /**
   * The dirty participants a pass visits, one bucket per nesting depth; within a depth they keep enrolment order.
   */
  private buckets(pick: (entry: Participant) => boolean): (Participant[] | undefined)[] {
    const buckets: (Participant[] | undefined)[] = [];
    const pass = ++this.passCount;
    this.participants.forEach((entry) => {
      if (!pick(entry)) return;
      const depth = depthOf(entry.element);
      const bucket = (buckets[depth] ??= []);
      entry.queuedPass = pass;
      entry.queuedDepth = depth;
      entry.queuedAt = bucket.length;
      bucket.push(entry);
    });
    return buckets;
  }

  /**
   * Runs one pass over the dirty participants, deepest bucket first; the caller repeats it until it returns false.
   * The buckets are built once, and the pass stops as soon as a handler enrols an element at or below the depth
   * being processed that the pass does not already hold: continuing would process the containers above it first.
   * The caller's next pass builds new buckets that include it at its depth.
   */
  private pass(kind: PassKind, pick: (entry: Participant) => boolean, visit: (entry: Participant) => void): boolean {
    const buckets = this.buckets(pick);
    if (!buckets.length) return false;
    this.passKind = kind;
    this.passStale = false;
    for (let depth = buckets.length - 1; depth >= 0; depth--) {
      const bucket = buckets[depth];
      if (!bucket) continue;
      this.passDepth = depth;
      this.restartPass = false;
      try {
        for (let index = 0; index < bucket.length; index++) {
          if (this.restartPass) return true;
          this.passIndex = index;
          this.visitSkipped = false;
          const entry = bucket[index];
          // a handler that ran earlier in this pass may have cleared the entry's pending flags
          if (pick(entry)) visit(entry);
        }
      } finally {
        this.passDepth = -1;
        this.passIndex = -1;
      }
      if (this.restartPass) return true;
    }
    return true;
  }

  private announceValues(): boolean {
    return this.pass(
      VALUE,
      (entry) => entry.valueDirty || entry.structural !== undefined,
      (entry) => {
        const { structural } = entry;
        const dirty = entry.valueDirty;
        const force = entry.forceValue;
        entry.structural = undefined;
        entry.valueDirty = false;
        entry.forceValue = false;
        hooks(entry.element)[TxAnnounceValue](this, dirty, force, structural);
      },
    );
  }

  private announceFlags(): boolean {
    return this.pass(
      FLAGS,
      (entry) => entry.flagsDirty,
      (entry) => {
        entry.flagsDirty = false;
        hooks(entry.element)[TxAnnounceFlags]();
      },
    );
  }

  private settleValidity(): boolean {
    return this.pass(
      VALIDITY,
      (entry) => entry.validityDirty,
      (entry) => {
        entry.validityDirty = false;
        hooks(entry.element)[TxSettleValidity](this);
      },
    );
  }
}

/** the transaction every mutating operation currently joins; undefined while none is open */
let current: Transaction | undefined;

/** the handle of the open transaction, which a nested call that joins it also receives */
let currentHandle: TransactionHandle | undefined;

/** The open transaction, for the bookkeeping an element does only while one is open. */
export function currentTransaction(): Transaction | undefined {
  return current;
}

/**
 * Thrown to unwind the transaction from the point of the call. It is a signal, not an error: transaction() catches
 * it, rolls back and returns undefined, and no failure is reported.
 */
class RollbackSignal {}

export interface TransactionControl {
  /**
   * Undoes everything the transaction has done and ends it, announcing nothing. It unwinds from the point of the
   * call, so no code after it runs and mutates a transaction that is rolled back. There are no savepoints: a nested
   * call rolls back the whole transaction it joined, not only its own part.
   *
   * @throws TypeError if the transaction the handle belongs to has already closed.
   */
  rollback(): never;
}

/**
 * The handle a transaction passes to the callbacks that take part in it. It becomes invalid when the transaction
 * closes: a handle kept after that refers to a transaction that no longer exists, and using it to roll back the
 * transaction open at that time would roll back an unrelated operation.
 */
class TransactionHandle implements TransactionControl {
  private open = true;

  /**
   * Set by `rollback()`. The signal it throws can be caught by a `try`/`catch` in the application's code; the
   * transaction reads this flag when the callback returns and rolls back all the same.
   */
  rollbackRequested = false;

  rollback(): never {
    if (!this.open) {
      throw new TypeError(
        'this transaction handle is spent: the transaction that handed it out has closed. A handle is only ' +
          'usable inside the call that received it.',
      );
    }
    this.rollbackRequested = true;
    throw new RollbackSignal();
  }

  close(): void {
    this.open = false;
  }
}

function rejectThenable(result: unknown): void {
  if (result != null && typeof (result as PromiseLike<unknown>).then === 'function') {
    throw new TypeError(
      'a transaction may not be asynchronous: the callback returned a thenable. Do the awaiting outside and open ' +
        'a transaction for each synchronous part.',
    );
  }
}

/**
 * Runs `fn` as one atomic change. Its writes are applied to the elements immediately, and the resulting events are
 * announced once, at the end, for the net result.
 *
 * It is a free function, not a method of an element: one transaction is open at a time, held in this module, and
 * every mutating operation anywhere joins it, so a method on an element would suggest a scope it does not have.
 *
 * A call made while a transaction is open joins it: nothing is committed until the outermost call returns. An
 * exception thrown from `fn` rolls back the whole transaction and is rethrown; `tx.rollback()` rolls it back
 * without an error, and the call returns undefined.
 *
 * The handle `fn` receives is usable only for the duration of that call; calling it afterwards throws a TypeError.
 *
 * @throws TypeError immediately if `fn` returns a thenable: a transaction cannot span an await.
 */
export function transaction<R>(fn: (tx: TransactionControl) => R): R | undefined {
  if (current) {
    const joined = fn(currentHandle!);
    rejectThenable(joined);
    return joined;
  }

  const tx = new Transaction();
  const handle = new TransactionHandle();
  current = tx;
  currentHandle = handle;
  let result: R;
  try {
    result = fn(handle);
    rejectThenable(result);
    if (handle.rollbackRequested) throw new RollbackSignal();
    tx.commit();
  } catch (error) {
    // the commit may have announced part of the change before the throw; the state is restored regardless, and
    // what a handler did with the events it already received is a side effect no snapshot covers
    tx.rollback();
    if (error instanceof RollbackSignal) return undefined;
    throw error;
  } finally {
    current = undefined;
    currentHandle = undefined;
    handle.close();
  }
  tx.settle();
  return result;
}

/**
 * Runs a mutating operation inside the open transaction, or opens one for the operation if none is open. Every
 * mutation in the library goes through this function.
 */
export function transactional<R>(fn: (tx: Transaction) => R): R {
  if (current) return fn(current);
  return transaction(() => fn(current!)) as R;
}

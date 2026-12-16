import { ref, type Ref, watch } from 'vue';

import { PendingPromises, RemoveErrorsOnSubmit } from '../element-state';
import type { FieldBase } from '../field-base';
import { AbortEventHandlingException } from '../field.interface';

import { ExecuteAction } from './execute-action';

/**
 * The element a `SubmitAction` or a `RejectAction` works on: an element, or a callback that returns it for the
 * action the handler is registered on.
 */
export type CommandTarget = FieldBase | ((action: FieldBase) => FieldBase | null | undefined);

/** An `ExecuteAction` that works on a target element. */
export abstract class TargetedExecuteAction extends ExecuteAction {
  protected abstract readonly target: CommandTarget;

  /** The element this handler works on when it runs on `action`, or undefined where the callback returns none. */
  targetFor(action: FieldBase): FieldBase | undefined {
    const target = this.target;
    return typeof target === 'function' ? (target(action) ?? undefined) : target;
  }
}

/** How a `SubmitAction` treats its target. */
export interface SubmitOptions {
  /**
   * Whether a result other than `undefined` is written back with `target.rebind(result)`, which makes it the new
   * baseline: `isChanged` is false, `touched` is false and the errors are revalidated. Defaults to true.
   */
  rebind?: boolean;
  /**
   * Whether an `'editable'` target is `'readonly'` while the handler runs, so no input reaches it during the
   * submit. Defaults to true.
   */
  lock?: boolean;
  /**
   * What an invalid or `pending` target does to the action. `'touch'` (the default): the action is not executable
   * only while a submit runs whose target overlaps this one: the same element, a container above it or an element
   * below it, by this or another `SubmitAction`. An invalid target, a validation and a promise passed to
   * `keepPending()` do not disable it: `execute()` sets `target.touched = true`, so every element below it shows its
   * errors, waits for the validation and the promises, and on an invalid target ends with a `SubmitRefusedException`
   * with `reason` `'invalid'`. The errors of an element the user cannot see or edit (`visibility` other than
   * `'full'`, `access` `'readonly'`) still make the target invalid, and the touch shows no error the user can act on
   * there. `'disable'`: the action is not executable while the target is invalid or `pending` or such a submit
   * runs, and `execute()` ends with the same exception without touching the target.
   */
  invalid?: 'touch' | 'disable';
}

/** What `execute()` of an action with a `SubmitAction` resolves with after a successful submit. */
export interface SubmitResult<R = any> {
  /** The action that ran the submit. */
  action: FieldBase;
  /** The value passed to the handler: the target's `value`. */
  sent: unknown;
  /** The value the handler returned. */
  received: R;
}

/** Reactive counts of running submits, created on first access, so `canExecute()` re-renders a button. */
const targetCounters = new WeakMap<FieldBase, Ref<number>>();
const subtreeCounters = new WeakMap<FieldBase, Ref<number>>();

function counter(counters: WeakMap<FieldBase, Ref<number>>, element: FieldBase): Ref<number> {
  let count = counters.get(element);
  if (!count) {
    count = ref(0);
    counters.set(element, count);
  }
  return count;
}

/**
 * Counts a submit of `target`: on the target, and on it and every container above it as a submit at or below them.
 * Returns the function that ends the count on the same elements.
 */
function startSubmit(target: FieldBase): () => void {
  const chain: Ref<number>[] = [counter(targetCounters, target)];
  for (let element: FieldBase | undefined = target; element; element = element.parent) {
    chain.push(counter(subtreeCounters, element));
  }
  chain.forEach((count) => count.value++);
  return () => chain.forEach((count) => count.value--);
}

/** True while a submit runs on `target`, on an element below it or on a container above it. */
function overlappingSubmit(target: FieldBase): boolean {
  if (counter(subtreeCounters, target).value > 0) return true;
  for (let above = target.parent; above; above = above.parent) {
    if (counter(targetCounters, above).value > 0) return true;
  }
  return false;
}

/**
 * Resolves when `element.validating` is false and no promise passed to `keepPending()` at or below it is unsettled.
 * The actions running below it are not waited for: the submitting action is one of them.
 */
function validated(element: FieldBase): Promise<void> {
  const running = () => element.validating || element[PendingPromises];
  if (!running()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(
      running,
      (still) => {
        if (still) return;
        stop();
        resolve();
      },
      { flush: 'sync' },
    );
  });
}

/**
 * The base of the exceptions a `TargetedExecuteAction` ends with when its command did not complete. `execute()`
 * resolves with it. A `SubmitAction` ends with a `SubmitFailedException` or a `SubmitRefusedException`, so the
 * resolved value of a submit is `SubmitResult | CommandException`.
 */
export abstract class CommandException extends AbortEventHandlingException {}

/** The `CommandException` a `SubmitAction` ends with when its handler throws or rejects; `cause` is what it threw. */
export class SubmitFailedException extends CommandException {
  constructor(cause: unknown) {
    super('the submit handler failed', { cause });
  }
}

/**
 * Why a `SubmitAction` refused to submit: the target is invalid, or a submit runs whose target is the target, a
 * container above it or an element below it.
 */
export type SubmitRefusalReason = 'invalid' | 'running';

/**
 * The `CommandException` a `SubmitAction` ends with when it refuses to submit and does not call the handler;
 * `reason` states why.
 */
export class SubmitRefusedException extends CommandException {
  constructor(public readonly reason: SubmitRefusalReason) {
    super(reason === 'invalid' ? 'the submitted element is invalid' : 'a submit of an overlapping target is running');
  }
}

/**
 * Sends the value of `target` to `handler`. On `execute()` it:
 *
 * 1. sets `target.touched = true` unless `invalid` is `'disable'`, which concludes the edit in progress: the errors
 *    whose rule removes them on `'edit'` are removed where the value has changed since they were written;
 * 2. waits until `target.validating` is false and no promise passed to `keepPending()` at or below the target is
 *    unsettled, so a validation started before or in the same event is finished and an upload in progress has
 *    written its result. It does not await `target.settled()`: the action is `busy` while it runs, so the target is
 *    `pending` until it returns. Unless `invalid` is `'disable'`, it then sets `target.touched = true` again, so a
 *    value written meanwhile (an upload) concludes its edit as in step 1, and waits for the validation that starts;
 * 3. where `target.valid` is false, ends with a `SubmitRefusedException` with `reason` `'invalid'`, which
 *    `execute()` resolves with;
 * 4. removes, from the target and every element below it, the errors whose rule removes them on `'submit'` (see
 *    `ErrorPolicy`);
 * 5. where the target's `access` is `'editable'` and `lock` is not false, sets it to `'readonly'`;
 * 6. calls `handler(target.value, target)` and awaits it;
 * 7. where the result is not `undefined` and `rebind` is not false, calls `target.rebind(result)`;
 * 8. sets the target's `access` back to `'editable'` where step 5 set it and it is still `'readonly'`, whether the
 *    handler succeeded or failed;
 * 9. calls the next handler in the chain and returns a `SubmitResult`: the action, the value sent and the value
 *    `handler` returned.
 *
 * An `execute()` while a submit runs, by this or another `SubmitAction`, whose target is the target, a container
 * above it or an element below it, is refused with a `SubmitRefusedException` with `reason` `'running'`, as
 * `canExecute()` reports.
 *
 * A `handler` that throws or rejects ends the submit with a `SubmitFailedException` whose `cause` is the error;
 * `execute()` resolves with it and the target is not changed. Mapping a server's field errors to the fields is the
 * handler's: it writes them to `field.errors` before it throws.
 *
 * The resolved value is `SubmitResult<R> | CommandException`. `execute()` is typed `Promise<any>`, because the
 * chain may hold other handlers; the caller states the type where it awaits the result.
 *
 * `'readonly'` sends and validates the target as `'editable'` does, so its `value`, `valid` and `isChanged` do not
 * change and no validator runs because of the lock; the members inherit it through `effectiveAccess`, so every
 * input below the target is not enabled while the handler runs. The rebind in step 7 replaces the target's value
 * with the result, so a change written to the target by code while the handler runs is lost and `isChanged` is
 * false afterwards. `busy` and `pending` report the running submit.
 *
 * A promise passed to `keepPending()` that never settles keeps step 2 waiting and the action not executable; the
 * application settles it (an upload timeout). Removing the element with the promise from the target ends the wait.
 * A promise that rejects ends the wait as well: the field keeps the value it had before the upload, and the submit
 * sends that value.
 *
 * `canExecute()` is false while a submit runs, by this or another `SubmitAction`, whose target is the target, a
 * container above it or an element below it: two such submits would send and rebind the same values. A validation
 * or a promise passed to `keepPending()` does not make it false, because step 2 waits for them. With `invalid`
 * `'disable'`, it is true only while the target is valid and not `pending` and no such submit runs.
 */
export class SubmitAction<R = any> extends TargetedExecuteAction {
  protected readonly target: CommandTarget;

  constructor(
    target: CommandTarget,
    handler: (value: any, target: FieldBase) => R | Promise<R>,
    options: SubmitOptions = {},
  ) {
    super(async (action, supr, params): Promise<SubmitResult<R>> => {
      const element = this.targetFor(action);
      if (!element) throw new Error('SubmitAction: the target callback returned no element');
      if (overlappingSubmit(element)) throw new SubmitRefusedException('running');
      const endSubmit = startSubmit(element);
      try {
        // touching first concludes the edit, which removes the errors whose rule removes them on 'edit'
        if (this.touchesInvalid) element.touched = true;
        await validated(element);
        if (this.touchesInvalid) {
          // a value written while the submit waited (an upload) concludes its edit as well
          element.touched = true;
          await validated(element);
        }
        if (!element.valid) throw new SubmitRefusedException('invalid');
        element[RemoveErrorsOnSubmit]();
        const sent = element.value;
        let received: R;
        const locking = options.lock !== false && element.access === 'editable';
        if (locking) element.access = 'readonly';
        // an AccessChangingAction may refuse the lock, and an access written while the handler runs is kept
        const locked = locking && element.access === 'readonly';
        try {
          try {
            received = await handler(sent, element);
          } catch (error) {
            throw new SubmitFailedException(error);
          }
          if (received !== undefined && options.rebind !== false) element.rebind(received);
        } finally {
          if (locked && element.access === 'readonly') element.access = 'editable';
        }
        await supr(action, params);
        return { action, sent, received };
      } finally {
        endSubmit();
      }
    });
    this.target = target;
    this.touchesInvalid = options.invalid !== 'disable';
  }

  private readonly touchesInvalid: boolean;

  canExecute(action: FieldBase): boolean {
    const element = this.targetFor(action);
    if (element === undefined) return false;
    if (overlappingSubmit(element)) return false;
    return this.touchesInvalid || (element.valid && !element.pending);
  }
}

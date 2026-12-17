import { isEmpty, isEqual } from 'lodash-es';
import { reactive, toRaw, watch } from 'vue';

import { type Access, accessValues, isAccess } from './access';
import { AccessChangedAction, AccessChangingAction } from './actions/access-actions';
import ActionsMap from './actions/actions-map';
import {
  ContributionChangedAction,
  ContributionChangedActionClassIdentifier,
} from './actions/contribution-changed-action';
import { EnabledChangedAction, EnabledChangingAction } from './actions/enabled-actions';
import FieldActionBase, { ReleaseIfAbandoned } from './actions/field-action-base';
import { ValidChangedAction } from './actions/valid-changed-action';
import { ValueChangedAction, ValueChangedActionClassIdentifier } from './actions/value-changed-action';
import { VisibilityChangedAction, VisibilityChangingAction } from './actions/visibility-actions';
import { type Container } from './container';
import {
  BeginValidating,
  ChangedSinceErrors,
  type ElementSlots,
  ErrorPoliciesChanged,
  NoErrorsBaseline,
  PendingPromises,
  RemoveErrorsOnSubmit,
} from './element-state';
import { AbortEventHandlingException, type Extras, IBindParams, type IFieldParams } from './field.interface';
import { elementAdopted, elementCreated, pipeOriginalValue } from './plugins';
import {
  currentTransaction,
  type Transaction,
  SentNowhere,
  TxAnnounceValue,
  TxCapture,
  TxRestore,
  TxAnnounceFlags,
  TxSettleValidity,
  type TxSnapshot,
  type TxStructuralEvent,
  transactional,
} from './transaction';
import {
  defaultRule,
  ErrorPolicy,
  type ErrorPolicyRule,
  readRulesVersion,
  ruleIn,
  rulesArePositional,
} from './validators/error-policy';
import { type ErrorOrigin, ValidationError } from './validators/validation-error';
import { isVisibility, type Visibility, visibilityValues } from './visibility';
import { liveRefs } from './weak-elements';

/** The references to the bindings made from one declaration, and when the dead ones were last removed. */
interface BindingsMade {
  refs: Set<WeakRef<FieldBase>>;
  sweptAt: number;
}

/**
 * The bindings made from a declaration, held outside it and weakly: a binding is released with the record it
 * belongs to, and the declaration does not keep it alive. A rule registered on an item template reaches the rows
 * that already exist through this map; the declaration holds no other reference to them.
 */
const bindingsMade = new WeakMap<object, BindingsMade>();

/**
 * Milliseconds between two removals of dead references when a declaration records a binding. A reference whose
 * binding was collected is removed by the next recording after the interval, so the set of a declaration that
 * keeps making bindings holds at most the references recorded within one interval besides the live ones. No timer
 * is involved: a declaration that records nothing keeps its set until its next recording or registration.
 */
const SWEEP_INTERVAL = 60_000;

/** When each map of actions last released its abandoned actions; a map has no entry before its first registration. */
const abandonedReleasedAt = new WeakMap<ActionsMap, number>();

/** Removes the references whose binding was collected and returns the live bindings. */
function sweep(made: BindingsMade): FieldBase[] {
  const alive = liveRefs(made.refs);
  made.sweptAt = Date.now();
  return alive;
}

/**
 * The parameter keys that name what to register on an element. The constructor registers them and applies the
 * other keys, and `bind()` passes its overrides on whole, so these keys are listed here to keep them out of both
 * the element's members and its extended properties.
 */
const registrationParams: ReadonlySet<string> = new Set(['validators', 'actions']);

/**
 * Whether `key` names an accessor (a getter, a setter or both) declared on `element`'s prototype chain below
 * `Object.prototype`. A construction parameter with such a key is assigned to the element; any other key is an
 * extended property.
 */
function accessorOf(element: object, key: string): boolean {
  for (let proto = Object.getPrototypeOf(element); proto && proto !== Object.prototype;) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (descriptor) return descriptor.get !== undefined || descriptor.set !== undefined;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/** formats a value for an error message: a string quoted, anything else through String() */
const describe = (value: unknown) => (typeof value === 'string' ? `'${value}'` : String(value));

/** formats the accepted values as a list for an error message */
const listOf = (values: readonly string[]) => values.map(describe).join(', ');

/** Whether a rule governs `error`: every origin but `'validator'` has one. */
const ruled = (error: ValidationError) => error.origin !== 'validator';

/** What an element with `access` sends: its value, `null` or nothing. `'editable'` and `'readonly'` send the same. */
const sendsAs = (access: Access) => (access === 'disabled' ? 'omit' : access === 'disabled-null' ? 'null' : 'value');

/** Whether a container with `access` sends none of its members: true where it does not send its value. */
const blocksBelow = (access: Access) => sendsAs(access) !== 'value';

/**
 * Throws a TypeError for a parameter object that contains `enabled`. `enabled` is read from `access` and has no
 * setter. Without this check, a parameter object that bypasses the type system (parsed from JSON, typed `any`)
 * has the key dropped by `bind()`, or rejected with a TypeError that does not name `access` as the replacement.
 */
function refuseEnabled(params: object): void {
  if (Object.hasOwn(params, 'enabled')) {
    throw new TypeError(
      `enabled is read from access and cannot be assigned; state access instead: ${listOf(accessValues)}`,
    );
  }
}

/**
 * The number of elements waiting for the record they belong to. A container that completes a record reads this
 * before it walks anything, so a form in which no element waits for its record does no walk.
 */
let incompleteRecords = 0;

/** The elements the reset in progress has reset, each after its members; null outside a reset. */
let resetElements: FieldBase[] | null = null;

export abstract class FieldBase<T = any, X extends object = Extras> {
  /** Makes Vue's reactive() and ref() hold an element as it is, without wrapping it in a proxy. */
  get __v_skip(): boolean {
    return true;
  }

  /** Makes isReactive() true for an element: its state is a reactive object. */
  get __v_isReactive(): boolean {
    return true;
  }

  /**
   * The tag that a structural comparison of two elements uses. An element keeps its state in private class fields,
   * so a walk over own keys reaches none of it. lodash reads this tag through Object.prototype.toString before it
   * compares anything and stops at a tag it does not recognise, so two elements are equal only if they are the
   * same element. The package's own `isEqual` compares an element by the value it holds.
   *
   * It is an accessor on the prototype, so it adds no own property to an element, and `Object.prototype.toString`
   * returns `[object Field]` instead of `[object Object]`. Each class declares its name as a literal, because a
   * minifier renames the class and the constructor's name would be the minified one.
   */
  get [Symbol.toStringTag](): string {
    return 'FormElement';
  }

  /**
   * The element's mutable state, in an object beside the element. `#state` is the tracked view of it: a slot read
   * through it inside an effect subscribes the effect to that slot, and a write to the slot re-runs the effect.
   * `#raw` is the same object without the proxy, used for bookkeeping that nothing renders from.
   *
   * Both are private class fields, so reflection over the element does not reach the state or the parent link in
   * it, and `JSON.stringify` or a lodash walk does not recurse from a child into its parent. A subclass reads its own
   * slot type through the accessors below.
   */
  readonly #state: ElementSlots<T>;

  readonly #raw: ElementSlots<T>;

  constructor(slots: ElementSlots<T>) {
    this.#raw = slots;
    this.#state = reactive(slots) as ElementSlots<T>;
    elementCreated(this);
  }

  /** the tracked view of this element's state; a subclass narrows the return type to its own slots */
  protected get state(): ElementSlots<T> {
    return this.#state;
  }

  /** the untracked view of this element's state; a subclass narrows the return type to its own slots */
  protected get raw(): ElementSlots<T> {
    return this.#raw;
  }

  abstract get value(): T;
  abstract set value(newValue: T);

  abstract get touched(): boolean;
  abstract set touched(touched: boolean);

  /**
   * Returns a new element of this one's class over `data`, with the same registered actions and extended
   * properties and a new change history. Every row a `List` builds is its item template bound to that row's data.
   * The new element's `declaration` is the element `bind()` is called on.
   *
   * `data` of `undefined` means no data: the new element holds what this one holds. An explicit `null` is data and
   * clears the value. In `overrides`, `originalValue` is applied when the key is present, `access` and `visibility`
   * default to this element's, and the extended properties given are written over the copied ones. The new element
   * is detached (no `parent`, no `fieldName`), so a container can take it.
   */
  abstract bind(data?: T, overrides?: IBindParams<T, X>): FieldBase<T, X>;

  /**
   * Replaces the data this element holds with `data`, in place. The instance, its actions, its extended properties
   * and its position in its container are unchanged, and the element ends in the state `bind(data)` produces: the
   * values are written, the change history starts over and the validators run.
   *
   * A key missing from `data` takes the declaration's value. The element keeps its `access`, `visibility` and
   * extended properties; bindings below it take their declaration's. Members announce their changes, the element
   * announces a validity change but no value change.
   */
  rebind(data: T): this {
    transactional((tx) => {
      tx.touch(this);
      // the baseline of a change the transaction has yet to announce is kept: the element is already enrolled to
      // announce that change, and moving the baseline to the new record would cancel the announcement. Both are
      // read before the reset, which enrols the element and, on a container, writes its own baseline.
      const owed = tx.willAnnounceValue(this);
      const { announcedValue, announcedContribution, validatedValue } = this.#raw;
      this.asReset(() => {
        this.resetTo(this.declaration, data);
        resetElements?.push(this);
      });
      // with no pending change, what the element now holds and sends is recorded as announced, so the commit
      // announces no change of either
      if (owed) Object.assign(this.#raw, { announcedValue, announcedContribution, validatedValue });
      else this.recordAnnounced();
    });
    return this;
  }

  /** The baseline `isChanged` compares the value against. */
  get originalValue(): T {
    return this.#state.originalValue;
  }

  set originalValue(newValue: T) {
    this.touchState();
    this.#state.originalValue = pipeOriginalValue(this, newValue);
  }

  /**
   * The extended properties of this element: properties a consumer attached beyond the members the class declares,
   * such as the label, hint or css class a UI layer binds to the input it renders for the element. The read is
   * tracked, so a template that reads `field.extra.label` re-renders when the property is written.
   *
   * Every property is optional here, whatever `X` declares: a parameter object need not contain any, and
   * setExtendedValues can write any subset, so a property `X` declares as required is present only after it has
   * been written.
   *
   * The object is frozen; change it with setExtendedValues. A transaction captures this object, so an in-place
   * write would leave a rollback with no previous state to restore.
   */
  get extra(): Readonly<Partial<X>> {
    return this.#state.extra as Readonly<Partial<X>>;
  }

  /**
   * Writes extended properties. The given values are merged over the existing ones, so a write of one property
   * keeps the others, and the merged object replaces the one the element held.
   */
  setExtendedValues(values: Partial<X>): void {
    this.touchState();
    this.#state.extra = Object.freeze({ ...this.#raw.extra, ...values });
  }

  /**
   * Returns the extended properties in a parameter object: every key that is not a member of the element. A key
   * that is a member when the parameters are applied (`value`, `access`, an accessor a subclass adds) belongs to
   * the element. A key that exists only on Object.prototype counts as extended. `validators` and `actions` are
   * neither: they name what to register on the element.
   *
   * A member a subclass declares as a class field is not a member at this point: class fields are defined on the
   * instance after the base constructor returns, and the parameters are applied inside it. A subclass that needs a
   * parameter assigned to a member of the same name declares that member as an accessor.
   */
  protected extendedOf(params: object): Partial<X> {
    // the accumulator has no prototype, so a params key of `__proto__` (possible in a parameter object parsed from
    // JSON) becomes an own property instead of calling the Object.prototype setter and replacing the accumulator's
    // prototype, which would make the ownership test below match keys that were never added
    const extended: Record<string, any> = Object.create(null);
    Object.entries(params).forEach(([key, value]) => {
      if (registrationParams.has(key)) return;
      if (!accessorOf(this, key)) extended[key] = value;
    });
    return extended as Partial<X>;
  }

  /** Applies a constructor's parameter object except `value` and the keys in `exclude`, and returns its `value`. */
  protected applyParams<V>(params: IFieldParams<V, X>, exclude: readonly string[] = []): V | undefined {
    const { value, validators, actions, ...otherParams } = params;
    // actions are registered before the remaining parameters are assigned, so a *Changing* action supplied here
    // also applies to those assignments
    this.registerInitialActions([...(validators || []), ...(actions || [])]);
    exclude.forEach((key) => delete (otherParams as Record<string, unknown>)[key]);
    this.assignParams(otherParams);
    return value;
  }

  /**
   * The parameter object a binding is constructed with: `value`, `originalValue` when `overrides` has the key, and
   * `access` and `visibility` from `overrides`, else from this element.
   */
  protected bindingParams<V>(value: V, overrides?: IBindParams<any, X>): IFieldParams<V, X> {
    return {
      value,
      ...(overrides && 'originalValue' in overrides ? { originalValue: overrides.originalValue } : {}),
      access: overrides?.access ?? this.access,
      visibility: overrides?.visibility ?? this.visibility,
    } as IFieldParams<V, X>;
  }

  /**
   * Applies a parameter object: a key that names an accessor of the element is assigned to the element, and every
   * other key becomes an extended property. A key named like a method or another non-accessor member (`validate`,
   * `bind`, `settled`) is stored in `extra` and leaves the member as it is. Assigning a getter-only accessor throws a
   * TypeError, so a parameter object that bypasses the type system and contains `valid` or `parent` throws.
   */
  protected assignParams(params: object): void {
    refuseEnabled(params);
    const extended = this.extendedOf(params);
    Object.entries(params).forEach(([key, value]) => {
      if (Object.hasOwn(extended, key) || registrationParams.has(key)) return;
      (this as any)[key] = value;
    });
    if (!isEmpty(extended)) this.setExtendedValues(extended);
  }

  /**
   * Adds this element to the record of the open transaction, if one is open. A write of a single slot that announces
   * nothing calls it instead of opening a transaction: outside a transaction such a write is atomic, and inside one
   * it must be restored by a rollback.
   */
  protected touchState(): void {
    currentTransaction()?.touch(this);
  }

  /**
   * Records all of this element's mutable state, so that a rolled-back transaction restores it exactly. The errors
   * array is copied because a validator modifies the array in place, and a subclass copies any other state it holds
   * by reference in the same way.
   *
   * The action map is not in the snapshot: no write modifies it, and an operation that replaces it registers its
   * own undo with the transaction, so every element captures the same shape.
   */
  protected [TxCapture](): TxSnapshot {
    return { ...this.#raw, errors: [...this.#raw.errors] };
  }

  /**
   * Restores a captured state. It writes through the tracked view, so an effect that ran on the state the
   * transaction produced runs again on the restored state, for the slots that differ.
   *
   * The two validation counters and the count of promises passed to `keepPending()` are not restored: they count
   * runs in flight. A rollback cancels the asynchronous validation runs the transaction started, and each cancelled
   * run ends its count when its promise settles; a kept promise is not cancelled and ends its count when it settles.
   * Restored counts would not match the ends still to come. The counters are left out of the assignment, so a
   * synchronous watcher does not see them change.
   */
  protected [TxRestore](snapshot: TxSnapshot): void {
    const restored: Partial<ElementSlots<T>> = { ...(snapshot as ElementSlots<T>) };
    delete restored.validatingCount;
    delete restored.validatingChildren;
    delete restored.pendingPromiseCount;
    Object.assign(this.#state, restored);
  }

  /**
   * True while an asynchronous validation is in flight on this element or on any element below it, so on a form it
   * covers the whole tree. It is computed from two counters, without a walk: the element's own runs, and the number
   * of its children whose `validating` is true. A child that becomes validating or stops validating updates its
   * container's counter, and a change of the container's `validating` updates the counter above it. A transition
   * costs one step per nesting level; a read costs one counter comparison.
   */
  get validating(): boolean {
    return this.#state.validatingCount > 0 || this.#state.validatingChildren > 0;
  }

  /**
   * Counts one asynchronous validation run as started and returns the function that counts it as ended. The
   * function ends that run only: a second call does nothing, so `validating` and `settled()` cannot report the end
   * of a run that is still in flight.
   */
  [BeginValidating](): () => void {
    const wasIdle = !this.validating;
    this.#state.validatingCount++;
    if (wasIdle) this.container?.childValidatingChanged(true);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#state.validatingCount--;
      if (!this.validating) this.container?.childValidatingChanged(false);
    };
  }

  /**
   * Records that a child's `validating` became true or false, and passes the transition up if it changes this
   * element's own `validating`; a no-op on an element without children.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected childValidatingChanged(started: boolean): void {}

  /**
   * Keeps this element `pending` until `promise` settles, and returns a promise that settles as `promise` does, with
   * its value or its error. Meanwhile `pending` is true on this element and on every container above it, `settled()`
   * waits, and a `SubmitAction` whose target is this element or a container above it waits before it sends the value.
   * `busy` does not change.
   *
   * The count ends after `promise` settles, after the reactions `promise` already had then. An asynchronous result
   * that belongs in the form is written inside `promise` (`keepPending(upload(file).then((id) => (field.value =
   * id)))`), so it is in the form when `settled()` resolves. A rejected `promise` ends the count as a fulfilled one
   * does; the returned promise rejects with its error, which the caller handles.
   *
   * Each call is counted on its own. A value write, `rebind()`, a transaction rollback or removing the element from
   * its container does not end the count; a removed element no longer makes its former container `pending`.
   * `promise` must not await a `SubmitAction` of this element or of a container above it: the submit waits for
   * `promise`. A `promise` that never settles keeps the element `pending` and such a submit waiting; the caller
   * settles it, for example with a timeout on the upload.
   */
  keepPending<P>(promise: PromiseLike<P>): Promise<P> {
    this.#state.pendingPromiseCount++;
    return Promise.resolve(promise).finally(() => {
      this.#state.pendingPromiseCount--;
    });
  }

  /** True while a promise passed to `keepPending()` on this element or on any element below it has not settled. */
  get [PendingPromises](): boolean {
    return this.#state.pendingPromiseCount > 0;
  }

  /**
   * True while an `Action.execute()` at or below this element has not settled. On an `Action` it covers its own
   * runs, on a container the actions below it; on any other element it is false. See `pending`.
   */
  get busy(): boolean {
    return false;
  }

  /**
   * True while anything at or below this element has not settled. The three states an element reports:
   *
   * - `validating`: an asynchronous validation is running;
   * - `busy`: an `Action.execute()` is running;
   * - `pending`: `validating`, `busy`, or a promise passed to `keepPending()` has not settled.
   *
   * It is reactive. `settled()` resolves when it turns false.
   */
  get pending(): boolean {
    return this.validating || this.busy || this[PendingPromises];
  }

  /**
   * Resolves when `pending` is false: no asynchronous validation, no unsettled `Action.execute()` and no unsettled
   * promise passed to `keepPending()` at or below this element. If nothing is running, the returned promise is
   * already resolved.
   *
   * It covers only the moment it resolves: work started later makes the element run again, so a caller that needs
   * a settled tree reads what it needs immediately after the await.
   */
  settled(): Promise<void> {
    if (!this.pending) return Promise.resolve();
    return new Promise((resolve) => {
      // sync flush, so the promise resolves in the write that ended the last run, not a tick later
      const stop = watch(
        () => this.pending,
        (running) => {
          if (running) return;
          stop();
          resolve();
        },
        { flush: 'sync' },
      );
    });
  }

  /**
   * List of errors. The returned array is the one the element holds, and a validator modifies it in place, so this
   * getter adds the element to an open transaction's record: otherwise a rollback would restore everything except
   * the errors.
   *
   * The array and its members are Vue proxies, not the raw instances a validator returned: `field.errors[0] ===
   * myError` is `false` even for the same error. Compare identity with `toRaw()`.
   *
   * Whether an error of an origin other than `'validator'` counts towards `valid`, and when the element removes it
   * by itself, is the rule of its origin: see `ErrorPolicy`.
   */
  get errors(): ValidationError[] {
    this.touchState();
    // a validator reads the errors while a write is in progress, after the value changed: the value recorded there
    // would be the changed one. A read inside a transaction records nothing, and a change before the next read
    // outside one is recorded as a change (errorsAfterChange)
    if (!currentTransaction()) this.noteErrorsBaseline();
    return this.#state.errors;
  }

  set errors(newValue: ValidationError[]) {
    this.touchState();
    this.#state.errors = newValue;
    this.#raw.errorsBaseline = NoErrorsBaseline;
    this.noteErrorsBaseline();
  }

  /** Records the value the element holds as `errorsBaseline` where it holds a ruled error and has none recorded. */
  private noteErrorsBaseline(): void {
    const raw = this.#raw;
    if (raw.errorsBaseline !== NoErrorsBaseline || !raw.errors.some(ruled)) return;
    raw.errorsBaseline = toRaw(this.value);
  }

  /**
   * The rule of `origin` for this element: the one stated by the nearest `ErrorPolicy` naming it, on this element or
   * on a container above it, and otherwise the default. The walk reads `parent` through the tracked view, so a
   * validity computed over it follows the element into another container.
   */
  private ruleOf(origin: ErrorOrigin): ErrorPolicyRule {
    for (const element of this.selfAndAbove()) {
      const actions = element.boundActions;
      if (!actions?.willTrigger(ErrorPolicy.classIdentifier)) continue;
      const policies = actions.ofClass(ErrorPolicy.classIdentifier);
      for (let index = policies.length - 1; index >= 0; index--) {
        const rule = ruleIn(policies[index] as ErrorPolicy, origin);
        if (rule) return rule;
      }
    }
    return defaultRule(origin);
  }

  /** This element and every container above it, nearest first. */
  private selfAndAbove(): FieldBase[] {
    const chain: FieldBase[] = [this];
    for (let above = this.parent; above; above = above.parent) chain.push(above);
    return chain;
  }

  /** Whether `errors`, held by this element, leave it valid: none of them counts towards validity. */
  protected ownErrorsValid(errors: readonly ValidationError[]): boolean {
    if (errors.length === 0) return true;
    return !errors.some((error) => {
      if (!ruled(error)) return true;
      readRulesVersion();
      return this.ruleOf(error.origin).validEffect;
    });
  }

  /**
   * Removes the ruled errors whose rule `removes` accepts and returns whether it removed any. The caller has added
   * the element to the transaction and recomputes its validity.
   */
  private removeErrors(removes: (rule: ErrorPolicyRule) => boolean): boolean {
    const errors = this.#state.errors;
    let removed = false;
    for (let i = errors.length - 1; i >= 0; i--) {
      if (ruled(errors[i]) && removes(this.ruleOf(errors[i].origin))) {
        errors.splice(i, 1);
        removed = true;
      }
    }
    if (!this.#raw.errors.some(ruled)) this.#raw.errorsBaseline = NoErrorsBaseline;
    return removed;
  }

  /**
   * Called when `touched = true` is written on this element: on it and on every container above it, the errors whose
   * rule removes them on `'edit'` are removed where the element's value differs from the one recorded when they
   * were written.
   */
  protected editConcluded(): void {
    const holds = (element: FieldBase) =>
      element.#raw.errors.some((error) => ruled(error) && element.ruleOf(error.origin).removeOn === 'edit');
    const chain = this.selfAndAbove().filter(holds);
    if (chain.length === 0) return;
    transactional((tx) => {
      for (const element of chain) {
        const raw = element.#raw;
        const baseline = raw.errorsBaseline;
        tx.touch(element);
        if (baseline === NoErrorsBaseline) {
          // nothing recorded and no change since the errors were written: the value they describe is this one
          raw.errorsBaseline = toRaw(element.value);
          continue;
        }
        if (baseline !== ChangedSinceErrors && isEqual(element.value, baseline)) continue;
        element.removeErrors((rule) => rule.removeOn === 'edit');
        tx.markValidityDirty(element);
      }
    });
  }

  /** Removes, on this element and every element below it, the errors whose rule removes them on `'submit'`. */
  [RemoveErrorsOnSubmit](): void {
    transactional((tx) => {
      const visit = (element: FieldBase) => {
        if (element.#raw.errors.some(ruled)) {
          tx.touch(element);
          if (element.removeErrors((rule) => rule.removeOn === 'submit')) tx.markValidityDirty(element);
        }
        element.members.forEach(visit);
      };
      visit(this);
    });
  }

  /**
   * Recomputes the validity of every element at or below this one that holds a ruled error, after the rules over
   * those errors may have changed.
   */
  [ErrorPoliciesChanged](): void {
    transactional((tx) => {
      const visit = (element: FieldBase) => {
        if (element.#raw.errors.some(ruled)) tx.markValidityDirty(element);
        element.members.forEach(visit);
      };
      visit(this);
    });
  }

  /**
   * The container that holds this element: the Group it is a member of, or the List whose row it is, and
   * undefined while no container holds it. Only the container writes it. The read is tracked, so an effect that
   * reads it (`v-if="field.parent"`) re-runs when a container takes or releases the element.
   *
   * The type is `Container`, which declares no members: a sibling lookup narrows it, either with
   * `field.parent instanceof Group` or with a cast where the structure guarantees the type.
   */
  get parent(): Container | undefined {
    return this.#state.parent;
  }

  /** The same link, typed as `FieldBase`. */
  private get container(): FieldBase | undefined {
    return this.#state.parent;
  }

  /** The name the containing Group holds this element under; undefined for a List row and for a detached element. */
  get fieldName(): string | undefined {
    return this.#state.fieldName;
  }

  /**
   * The element this one was declared as: itself for an element built from parameters, and the element it was
   * bound from for a binding, transitively, so a binding of a binding has the same declaration. Every row a `List`
   * builds from its item template is a binding of it, so a row's member and the corresponding item template member
   * have the same `declaration`, and an action registered on the item template can distinguish the two.
   * `registerAction()` on a binding registers on its declaration (see `boundActions`).
   */
  get declaration(): FieldBase {
    return this.#raw.declaration ?? this;
  }

  /** The elements this one holds: a Group's members, a List's rows, none for a leaf. */
  protected get members(): FieldBase[] {
    return [];
  }

  /**
   * Returns every element in this element's subtree, this element included, whose declaration is `declaration`. A
   * shared action uses it when the change happened in a different record than its targets (a form field that every
   * row of a list reacts to). It walks the subtree, so it is used only when resolution within a single record does
   * not apply.
   */
  bindingsOf(declaration: FieldBase): FieldBase[] {
    const canonical = declaration.declaration;
    const found: FieldBase[] = [];
    const visit = (element: FieldBase) => {
      if (element.declaration === canonical) found.push(element);
      element.members.forEach(visit);
    };
    visit(this);
    return found;
  }

  /** set while an eager pass over this element is waiting for the record the element belongs to */
  declare protected _recordPending?: boolean;

  /**
   * Marks that an eager pass over this element did not find an element it needs, because the record this element
   * belongs to was not assembled yet: a `List` row is built member by member and its members are bound before the
   * row holds them, so a validator comparing two of them runs before the row exists. The container that completes
   * the record runs the pass again; a pass that still finds nothing marks the element again, and the next container
   * above runs it.
   */
  markRecordIncomplete(): void {
    if (this._recordPending) return;
    this._recordPending = true;
    incompleteRecords++;
  }

  /**
   * Runs the pending eager passes in `element`'s subtree, once the record it belongs to is assembled.
   */
  protected completeRecords(element: FieldBase = this): void {
    if (incompleteRecords === 0) return;
    transactional(() => {
      const visit = (current: FieldBase) => {
        if (current._recordPending) {
          current._recordPending = false;
          incompleteRecords--;
          current.rerunEagerActions();
        }
        current.members.forEach(visit);
      };
      visit(element);
    });
  }

  /** Runs this element's eager actions over the value it holds and recomputes its validity. */
  private rerunEagerActions(): void {
    transactional((tx) => {
      this.boundActions?.triggerEager(this, this.contribution, this.contribution);
      tx.markValidityDirty(this);
    });
  }

  /**
   * The map of actions registered on a declaration; undefined until one is registered. A binding has no map of its
   * own: its slot holds the same map as its declaration.
   */
  declare protected _actions?: ActionsMap;

  /**
   * The actions registered for this element; undefined if none are registered. A binding holds its declaration's
   * map itself, not a copy, so a trigger reads one property, and a rule registered on a `List`'s item template
   * reaches every row through the shared map, including rows built before the registration.
   */
  protected get boundActions(): ActionsMap | undefined {
    return this._actions;
  }

  /** Records that `binding` was made from this element, so a later registration can reach it. */
  protected noteBinding(binding: FieldBase): void {
    let made = bindingsMade.get(this);
    if (!made) {
      made = { refs: new Set(), sweptAt: Date.now() };
      bindingsMade.set(this, made);
    } else if (Date.now() - made.sweptAt >= SWEEP_INTERVAL) {
      sweep(made);
    }
    made.refs.add(new WeakRef(binding));
  }

  /** The live bindings made from this element's declaration and the declaration; removes the dead references. */
  protected get boundElements(): FieldBase[] {
    const declaration = this.declaration;
    const made = bindingsMade.get(declaration);
    return made ? [declaration, ...sweep(made)] : [declaration];
  }

  /**
   * The map registrations go into: the declaration's. The map is created on the first registration and assigned to
   * every binding already made from the declaration, so all of them read one map through their own slot.
   */
  protected get actions(): ActionsMap {
    const declaration = this.declaration;
    if (!declaration._actions) {
      const map = new ActionsMap();
      declaration.boundElements.forEach((element) => {
        element._actions = map;
      });
    }
    return declaration._actions!;
  }

  /**
   * Counts the writes that have changed the value of this element or of any element below it. A container reads it
   * before returning its cached value, and the read is tracked, so an effect that read a cached value re-runs when
   * a descendant is written.
   */
  protected get valueVersion(): number {
    return this.#state.valueVersion;
  }

  /**
   * Marks the value of this element and of every ancestor as outdated. It walks the parent chain only (one step per
   * nesting level); an ancestor rebuilds its value on the next read. The walk adds each element to the open
   * transaction, so a rollback restores the versions and no cached value outlives the state it was built from.
   */
  protected bumpValueVersion(): void {
    transactional((tx) => {
      tx.touch(this);
      this.#state.valueVersion++;
      let ancestor: FieldBase | undefined = this.parent;
      while (ancestor) {
        tx.touch(ancestor);
        ancestor.#state.valueVersion++;
        ancestor = ancestor.parent;
      }
    });
  }

  /**
   * Marks that this element's value changed, and with it the value of every container above it. Nothing is
   * announced here: at commit the transaction determines which enrolled elements hold a different value and
   * announces each of them once.
   *
   * Every value change of an element passes through here, so this is where the element removes the errors whose
   * rule removes them on `'change'`, and records that its value changed where it holds a ruled error with no value
   * recorded to compare against. The removal is part of the transaction and a rollback restores the errors.
   *
   * `force` means the caller has established that the value changed (a list with one item more or fewer is a
   * different list whatever the items compare as), so the commit announces it without a comparison.
   */
  protected propagateValueChanged(force: boolean = false): void {
    transactional((tx) => {
      tx.markValueChanged(this, force);
      this.errorsAfterChange(tx);
      tx.markValidityDirty(this);
      this.parent?.notifyValueChanged();
    });
  }

  /** What a change of the element's value does to its ruled errors; see `propagateValueChanged`. */
  private errorsAfterChange(tx: Transaction): void {
    const raw = this.#raw;
    if (!raw.errors.some(ruled)) return;
    tx.touch(this);
    this.removeErrors((rule) => rule.removeOn === 'change');
    if (raw.errorsBaseline === NoErrorsBaseline && raw.errors.some(ruled)) raw.errorsBaseline = ChangedSinceErrors;
  }

  /**
   * The last step of a construction: it runs inside the construction's transaction, with the parameters applied and
   * the value in place, before the element records its initial state.
   *
   * A subclass overrides it to complete the element. What it writes to the element itself is part of the
   * construction, not a change; a write to a member of a container is an ordinary change of that member.
   *
   * `params` is the parameter object the constructor received, if any.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected constructed(params?: object): void {}

  /**
   * Re-reads the old value the next announcements will report. A contribution is composed only when something
   * listens for it, so the stored copy is re-read here. A leaf records its value at every announcement, so that
   * copy is always current; a container, which composes its held value only for a listener, re-reads that too.
   */
  protected refreshPreviousValue(): void {
    this.#raw.announcedContribution = this.contribution;
  }

  /**
   * The validity validate() records and announces: computed from this element's own errors and the count of invalid
   * children, so a container computes it without walking its members. `valid` reads the live errors arrays instead;
   * the two differ only for an error written into a member without a validate() call, which is the documented
   * limitation of writing errors by hand.
   */
  protected get countedValid(): boolean {
    return this.ownErrorsValid(this.#raw.errors) && this.#raw.invalidChildren === 0;
  }

  /**
   * Makes this element the container of `child`: it sets the back-reference, records the name a Group holds the
   * child under, and adds the child to the invalid count. An element belongs to one container at a time, so a
   * child that already has a parent throws a TypeError; releaseChild() removes the link, after which the element
   * can be taken by another container. A container cannot take itself or a container above it, which also throws a
   * TypeError: the parent links would form a cycle, and a walk up them would not end. The child's state is private
   * to FieldBase, so a container writes the two slots through this method.
   */
  protected takeChild(child: FieldBase, fieldName?: string): void {
    transactional((tx) => {
      if (child.parent) throw new TypeError('This element already belongs to a container - pass a bind() of it');
      if (child === this) throw new TypeError('A container cannot hold itself or a container above it');
      for (let ancestor = this.parent; ancestor; ancestor = ancestor.parent) {
        if (ancestor === child) throw new TypeError('A container cannot hold itself or a container above it');
      }
      tx.touch(child);
      child.#state.fieldName = fieldName;
      // only a container that sends none of its members changes what the elements below it send
      const detached = blocksBelow(this.effectiveAccess) ? child.effectiveAccessFromHere() : undefined;
      // this is a Container: only a container holds children
      child.#state.parent = this as unknown as Container;
      // the containers above now determine what the child sends, so elements whose effective access changed are
      // validated again
      if (detached) child.revalidateWhereChanged(detached);
      // and the error policies above it now state the rules over its errors
      if (rulesArePositional()) child[ErrorPoliciesChanged]();
      this.adoptChild(child);
      elementAdopted(tx, child);
    });
  }

  /** Adds a child to this element's invalid count and validation counter. */
  protected adoptChild(child: FieldBase): void {
    transactional((tx) => {
      tx.touch(this);
      if (!child.#raw.valid && child.countsInContainer) this.#raw.invalidChildren++;
      // a run in flight below the child is now also below this element. The validation counters are outside the
      // snapshot, so the transfer registers its own undo, which reads the child at rollback time: a run that starts
      // below the child during the transaction is counted here too, and is still in flight after the rollback
      if (child.validating) this.childValidatingChanged(true);
      tx.whenRolledBack(() => {
        if (child.validating) this.childValidatingChanged(false);
      });
      // the invalid count changed, so this element's validity is recomputed
      tx.markValidityDirty(this);
    });
  }

  /**
   * Removes a child from this element's invalid count and clears its back-reference. With the link left in place,
   * the element would keep updating that container's invalid count and could not be taken by another container.
   */
  protected releaseChild(child: FieldBase): void {
    transactional((tx) => {
      tx.touch(this);
      tx.touch(child);
      if (!child.#raw.valid && child.countsInContainer) this.#raw.invalidChildren--;
      // released from a container that sent none of its members, the child is validated again where what it sends
      // changed
      const attached = blocksBelow(this.effectiveAccess) ? child.effectiveAccessFromHere() : undefined;
      // the undo reads the child at rollback time, as in adoptChild: after the rollback this element counts the runs
      // the child has in flight at that time
      if (child.validating) this.childValidatingChanged(false);
      tx.whenRolledBack(() => {
        if (child.validating) this.childValidatingChanged(true);
      });
      child.#state.parent = undefined;
      // the name is cleared with the link, so the element is as detached as one bind() returns
      child.#state.fieldName = undefined;
      if (attached) child.revalidateWhereChanged(attached);
      if (rulesArePositional()) child[ErrorPoliciesChanged]();
      tx.markValidityDirty(this);
    });
  }

  /**
   * Sets this element to the state of a new binding of `source` with `value`: `value` is written if supplied, and
   * `source`'s value otherwise; the change history (originalValue, touched) starts over, and the errors are cleared
   * and set again by the validators; extended properties are kept.
   */
  protected resetTo(source: FieldBase, value: any): void {
    transactional(() => {
      const target = value === undefined ? source.value : value;
      const dropped = this.errors.length > 0;
      if (dropped) this.errors = [];
      this.touched = false;
      const assigned = this.value !== target;
      this.value = target;
      this.originalValue = this.value;
      // an assignment that changed the value ran the validators over the new value. If it was a no-op, they run
      // here only if errors were cleared; otherwise the existing validation result for the unchanged value is kept.
      this.validate(!assigned && dropped);
    });
  }

  /**
   * Resets a member. A child reset from an element other than itself (a member of a bound group, a reused `List` row)
   * also takes `source`'s `access` and `visibility`, and its eager actions run again once the record is complete, so
   * the conditional rules apply over the new record. A child that is its own source (a member of a declared group)
   * keeps its flags.
   */
  protected resetChild(child: FieldBase, source: FieldBase, value: any): void {
    if (child !== source) {
      child.access = source.access;
      child.visibility = source.visibility;
      child.boundActions?.resetBinding(child);
    }
    child.resetTo(source, value);
    resetElements?.push(child);
  }

  /**
   * Runs `reset`, which resets elements to new records through `resetTo`, as one reset. Once every element holds
   * its new values, the rules of each reset element (its eager actions other than the validators) run over them, and
   * each records its baseline again, so `originalValue` includes what the rules changed: a member a conditional
   * access enables is in its container's baseline. A reset inside a reset is part of the outer one.
   */
  protected asReset(reset: () => void): void {
    if (resetElements) {
      reset();
      return;
    }
    const elements: FieldBase[] = [];
    resetElements = elements;
    try {
      reset();
    } finally {
      resetElements = null;
    }
    elements.forEach((element) =>
      element.boundActions?.triggerEagerRules(element, element.contribution, element.contribution),
    );
    elements.forEach((element) => element.recordBaseline());
  }

  /** Records what every element below this one holds as its baseline, each after its own members. */
  protected baselineMembers(): void {
    this.members.forEach((member) => {
      member.baselineMembers();
      member.recordBaseline();
    });
  }

  /**
   * Records what the element holds as its baseline at the end of a reset. A container also records it as the
   * value its listeners last heard: the container that reset it announces the change.
   */
  protected recordBaseline(): void {
    this.originalValue = this.value;
  }

  /**
   * Records a child's new validity in this element's invalid count; a no-op on an element without children.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected childValidityChanged(nowValid: boolean): void {}

  /**
   * Asks the `ActionClass` handlers about a write of `newValue` over `oldValue` and returns the value to write, or
   * undefined where the write does not happen: a handler aborted the run or returned `oldValue`. A returned value that
   * `isValid` rejects throws an Error naming it as not `noun` and listing `values`.
   */
  private askChanging<V extends string>(
    ActionClass: (abstract new (...args: any[]) => FieldActionBase) & { classIdentifier: symbol },
    newValue: V,
    oldValue: V,
    isValid: (value: unknown) => value is V,
    noun: string,
    values: readonly string[],
  ): V | undefined {
    const alteredValue = this.boundActions?.trigger(ActionClass, this, newValue, oldValue);
    if (alteredValue instanceof AbortEventHandlingException) return undefined;
    const written = alteredValue ?? newValue;
    if (!isValid(written)) throw new Error(`${describe(written)} is not ${noun}: ${listOf(values)}`);
    return written === oldValue ? undefined : written;
  }

  // default property handlers
  /**
   * How a rendering layer shows this element. It affects presentation only: what the element sends and whether it
   * is validated are determined by `access`, and visibility changes neither.
   */
  get visibility(): Visibility {
    return this.#state.visibility;
  }

  set visibility(newValue: Visibility) {
    const oldValue = this.#state.visibility;
    // writing the current value is not a change, so nothing runs: no *Changing* handler, no enrolment in the
    // transaction, no *Changed* event. The value setter follows the same rule
    if (newValue === oldValue) return;
    transactional((tx) => {
      // a handler that aborted the run or returned the current value cancels the write: nothing is written and
      // nothing is announced
      const written = this.askChanging(
        VisibilityChangingAction,
        newValue,
        oldValue,
        isVisibility,
        'a visibility',
        visibilityValues,
      );
      if (written === undefined) return;
      tx.touch(this);
      // the commit announces the net change: the value before the transaction's first write against the last one
      if (this.#raw.announcedVisibility === undefined) this.#raw.announcedVisibility = oldValue;
      this.#state.visibility = written;
      tx.markFlagsDirty(this);
    });
  }

  /**
   * What this element accepts and what it sends: `'editable'` and `'readonly'` send its value, `'disabled'` sends
   * nothing and `'disabled-null'` sends `null`, and only `'editable'` accepts input. The validators run over what
   * the element sends, and only where it is sent at all (see `effectiveAccess`), so a change of access that changes
   * what an element sends runs them again on that element, this one and the ones below it. A change between
   * `'editable'` and `'readonly'` changes what the element accepts, not what it sends, and runs nothing.
   */
  get access(): Access {
    return this.#state.access;
  }

  set access(newValue: Access) {
    const oldValue = this.#state.access;
    // as with visibility: writing the current value is not a change, and nothing runs
    if (newValue === oldValue) return;
    transactional((tx) => {
      // as with visibility: a handler that aborted the run or returned the current access cancels the write
      const written = this.askChanging(AccessChangingAction, newValue, oldValue, isAccess, 'an access', accessValues);
      if (written === undefined) return;
      const wasEnabled = this.enabled;
      const willBeEnabled = written === 'editable';
      if (willBeEnabled !== wasEnabled) {
        // enabled is read from access, so a handler that returns the current enabled cancels the write of an access
        // that would change it
        const enabledAnswer = this.boundActions?.trigger(EnabledChangingAction, this, willBeEnabled, wasEnabled);
        if (enabledAnswer instanceof AbortEventHandlingException) return;
        if (enabledAnswer != null && typeof enabledAnswer !== 'boolean') {
          throw new Error(`${describe(enabledAnswer)} is not what an EnabledChangingAction answers with: a boolean`);
        }
        if (enabledAnswer === wasEnabled) return;
      }
      tx.touch(this);
      const sendsDifferently = sendsAs(oldValue) !== sendsAs(written);
      const oldContribution = sendsDifferently && !this.composesValue ? this.contribution : undefined;
      const counted = sendsDifferently && this.countsInContainer;
      // what the elements below send changes only where this element starts or stops blocking them, and only if no
      // container above already blocks them
      const below =
        blocksBelow(oldValue) !== blocksBelow(written) && !(this.parent && blocksBelow(this.parent.effectiveAccess))
          ? this.effectiveAccessBelow()
          : undefined;
      this.#state.access = written;
      if (below) this.revalidateWhereChanged(below);
      if (sendsDifferently) {
        // a leaf's validators run here, over what it now sends; a container's run at the commit, where what it sends
        // is composed
        if (!this.composesValue) this.boundActions?.triggerEager(this, this.contribution, oldContribution);
        // the commit compares the element's contribution and that of every container above it again; what any of
        // them holds did not change
        this.contributionChanged(tx, counted);
      }
      if (this.#raw.announcedAccess === undefined) this.#raw.announcedAccess = oldValue;
      tx.markFlagsDirty(this);
    });
  }

  /**
   * The access of this element after the containers above it are applied. A container that sends nothing or `null`
   * sends none of its members, so below a `'disabled'` or `'disabled-null'` container every element is
   * `'disabled'`; below a `'readonly'` one an `'editable'` element is `'readonly'`. Otherwise it is the element's
   * own access.
   *
   * It determines whether the element's validators run: an element whose effective access is `'disabled'` is not
   * sent, so its validators produce no result and it has none of their errors. Otherwise they run over what the
   * element sends: its value, or `null`.
   */
  get effectiveAccess(): Access {
    const own = this.access;
    const above = this.parent?.effectiveAccess;
    if (above !== undefined && blocksBelow(above)) return 'disabled';
    if (above === 'readonly' && own === 'editable') return 'readonly';
    return own;
  }

  /**
   * Whether `effectiveAccess` is `'disabled'`, read from the untracked state. A validator reads it on every run,
   * where nothing renders from the result and a tracked walk up the containers would add a tracked read per level
   * to every write.
   */
  [SentNowhere](): boolean {
    if (this.#raw.access === 'disabled') return true;
    for (let above = this.#raw.parent; above; above = above.#raw.parent) {
      if (blocksBelow(above.#raw.access)) return true;
    }
    return false;
  }

  /**
   * True if `access` is `'editable'`: the element accepts input. It reads only `access` and concerns input, not
   * data: a `'readonly'` element is not enabled and still sends its value. What an element sends is read from
   * `access`.
   */
  get enabled(): boolean {
    return this.access === 'editable';
  }

  /**
   * True if `effectiveAccess` is `'editable'`: this element and every container above it accept input.
   */
  get effectiveEnabled(): boolean {
    return this.effectiveAccess === 'editable';
  }

  /** The effective access of this element and of every element below it, read before a change that may move it. */
  private effectiveAccessFromHere(): Map<FieldBase, Access> {
    const seen = this.effectiveAccessBelow();
    seen.set(this, this.effectiveAccess);
    return seen;
  }

  /** The effective access of every element below this one, read before a change that may move it. */
  private effectiveAccessBelow(): Map<FieldBase, Access> {
    const seen = new Map<FieldBase, Access>();
    const visit = (element: FieldBase) => {
      element.members.forEach((member) => {
        seen.set(member, member.effectiveAccess);
        visit(member);
      });
    };
    visit(this);
    return seen;
  }

  /**
   * Runs the validators again on every element whose effective access changed what it sends since `before` was
   * read: an element that is no longer sent loses their errors, and one that is now sent is validated over what it
   * sends.
   */
  private revalidateWhereChanged(before: Map<FieldBase, Access>): void {
    before.forEach((access, element) => {
      if (sendsAs(element.effectiveAccess) !== sendsAs(access)) element.rerunEagerActions();
    });
  }

  /**
   * What this element sends to its container's `value` or `fullValue`: its own value, `null`, or nothing. Every
   * container composes its values through this method.
   *
   * `fullValue` contains everything the form holds, so every element sends its value there. `value` contains what
   * the form sends, determined by `access`: `'disabled'` omits the element and `'disabled-null'` sends `null`,
   * whatever a container holds below it.
   */
  protected serializesAs(purpose: 'value' | 'fullValue'): 'value' | 'null' | 'omit' {
    return purpose === 'fullValue' ? 'value' : sendsAs(this.access);
  }

  /** What `child` sends to this container; a protected-access bridge like `childComposesValue`. */
  protected childSerializesAs(child: FieldBase, purpose: 'value' | 'fullValue'): 'value' | 'null' | 'omit' {
    return child.serializesAs(purpose);
  }

  /**
   * What this element sends to its container's `value`: its value where its access sends it, `null` for
   * `'disabled-null'`, and `undefined` for `'disabled'`, whose key or row is omitted. The element's validators run
   * over it, and `ContributionChangedAction` reports it.
   */
  get contribution(): unknown {
    switch (this.serializesAs('value')) {
      case 'omit':
        return undefined;
      case 'null':
        return null;
      default:
        return this.value;
    }
  }

  /**
   * The value `ValueChangedAction` reports for this element: its value. A container holds every member's value
   * whatever the member sends, so on a container it is its `fullValue`.
   */
  protected get holding(): any {
    return this.value;
  }

  /**
   * Whether the container holding this element counts its validity: true for every element that sends something,
   * `null` included. A `'disabled'` element sends nothing, so it is not counted, neither for an error written by
   * hand nor for one from a validator (validators do not run on it).
   */
  private get countsInContainer(): boolean {
    return this.serializesAs('value') !== 'omit';
  }

  /**
   * Processes a change of what this element sends: the element is enrolled so the commit compares its contribution
   * and recomputes its validity, the container's value is rebuilt, and an invalid element is added to or removed
   * from the container's invalid count as it starts or stops being counted.
   */
  private contributionChanged(tx: Transaction, wasCounted: boolean): void {
    tx.markValueChanged(this, false);
    tx.markValidityDirty(this);
    this.bumpValueVersion();
    const holder = this.container;
    if (!holder) return;
    const counted = this.countsInContainer;
    if (counted !== wasCounted && !this.#raw.valid) {
      tx.touch(holder);
      // for the invalid count, an invalid element that stops being counted is one that became valid, and vice versa
      holder.childValidityChanged(!counted);
      tx.markValidityDirty(holder);
    }
    this.parent!.notifyValueChanged();
  }

  /**
   * True for an element whose value is composed of its members' values. The commit builds such a value only if
   * something receives it, compares it by content (not identity), and runs the element's own validators with the
   * announcement: a container's validators read the composed value, which exists only after the members have been
   * written. A leaf's validators run at the write, so its announcement runs no eager pass.
   */
  protected get composesValue(): boolean {
    return false;
  }

  /**
   * Whether `child` composes its value from its own members. A container uses it to distinguish a nested container
   * from a leaf without knowing the child's class, as with `resetChild`.
   */
  protected childComposesValue(child: FieldBase): boolean {
    return child.composesValue;
  }

  /** Whether the commit compares what the element holds: always for a leaf, for a container only for a listener. */
  private get announcesHeld(): boolean {
    return !this.composesValue || !!this.boundActions?.willTrigger(ValueChangedActionClassIdentifier);
  }

  /** Whether the commit compares what the element sends: only for a `ContributionChangedAction` listener. */
  private get announcesContribution(): boolean {
    return !!this.boundActions?.willTrigger(ContributionChangedActionClassIdentifier);
  }

  /** Whether the commit runs the element's validators over what it sends: only on a container with eager actions. */
  private get validatesComposed(): boolean {
    return this.composesValue && !!this.boundActions?.hasEager;
  }

  /**
   * Announces what this element holds and what it sends at the end of the transaction. Each pair is (now, at the
   * last announcement), so a value that went A -> B -> A within the transaction is not announced. Events that
   * describe an operation (an item added, an item removed) are emitted first, in the order the operations happened.
   *
   * A container's validators read what it sends, which is composed here, so they run first, if it changed; a
   * leaf's ran at the write. `ValueChangedAction` reports what the element holds, and `ContributionChangedAction`
   * what it sends to its container.
   */
  protected [TxAnnounceValue](tx: Transaction, dirty: boolean, force: boolean, structural?: TxStructuralEvent[]): void {
    structural?.forEach((event) => this.boundActions?.trigger(event.actionClass, this, event.item, event.index));
    if (!dirty) return;
    const actions = this.boundActions;
    const composes = this.composesValue;
    const same = (a: unknown, b: unknown) => (composes ? isEqual(a, b) : a === b);

    // a container composes what it sends only where its validators read it
    if (this.validatesComposed) {
      const sent = this.contribution;
      const validated = this.#raw.validatedValue;
      if (force || !isEqual(sent, validated)) {
        tx.touch(this);
        this.#raw.validatedValue = sent;
        actions?.triggerEager(this, sent, validated);
      }
    }

    // what a container holds is composed only if something receives it; a leaf's is its value, with no composition.
    // The announced value is recorded before the event: a change a handler makes is a change of its own, compared
    // against this announcement
    if (this.announcesHeld) {
      const held = this.holding;
      const announced = this.#raw.announcedValue;
      if (force || !same(held, announced)) {
        tx.touch(this);
        this.#raw.announcedValue = held;
        actions?.trigger(ValueChangedAction, this, held, announced);
      }
    }

    if (this.announcesContribution) {
      const contribution = this.contribution;
      const announced = this.#raw.announcedContribution;
      if (!same(contribution, announced)) {
        tx.touch(this);
        this.#raw.announcedContribution = contribution;
        actions?.trigger(ContributionChangedAction, this, contribution, announced);
      }
    }
  }

  /**
   * Records what this element holds and sends as last announced, so the following commit announces no change of
   * either.
   */
  protected recordAnnounced(): void {
    // a baseline is composed only if something receives the announcement it is compared for; a registration that
    // adds a listener later re-reads it (refreshPreviousValue), and a leaf's value needs no composition
    if (this.announcesHeld) this.#raw.announcedValue = this.holding;
    if (this.announcesContribution) this.#raw.announcedContribution = this.contribution;
    if (this.validatesComposed) this.#raw.validatedValue = this.contribution;
    // errors given as a construction parameter are assigned before the value is in place: the value they describe
    // is the one the element ends with, recorded at the next read of its errors
    this.#raw.errorsBaseline = NoErrorsBaseline;
  }

  /**
   * Announces the net change of access, enabled and visibility over the transaction: `AccessChangedAction` and
   * `EnabledChangedAction` where the access differs from the one before the transaction's first write of it, and
   * `VisibilityChangedAction` likewise. A value that went back to where it started announces nothing.
   */
  protected [TxAnnounceFlags](): void {
    const raw = this.#raw;
    const previousAccess = raw.announcedAccess;
    if (previousAccess !== undefined) {
      raw.announcedAccess = undefined;
      const access = raw.access;
      if (access !== previousAccess) {
        this.boundActions?.trigger(AccessChangedAction, this, access, previousAccess);
        const enabled = access === 'editable';
        const wasEnabled = previousAccess === 'editable';
        if (enabled !== wasEnabled) this.boundActions?.trigger(EnabledChangedAction, this, enabled, wasEnabled);
      }
    }
    const previousVisibility = raw.announcedVisibility;
    if (previousVisibility !== undefined) {
      raw.announcedVisibility = undefined;
      if (raw.visibility !== previousVisibility) {
        this.boundActions?.trigger(VisibilityChangedAction, this, raw.visibility, previousVisibility);
      }
    }
  }

  /**
   * Computes the validity this element ends the transaction with and announces a change of it. The container is
   * updated first, so a handler reads an invalid count that already includes this element, and the container is
   * enrolled in the same transaction: its validity depends on its members', so a member whose validity changes
   * without a value change (an asynchronous validator, an error written by hand) makes the container recompute its
   * own. The transaction settles the deepest element first, so a container is settled after its members.
   */
  protected [TxSettleValidity](tx: Transaction): void {
    const oldValid = this.#raw.valid;
    const newValid = this.countedValid;
    if (newValid === oldValid) return;
    tx.touch(this);
    this.#raw.valid = newValid;
    // the validity goes to the container that holds this element; release clears the link, so a removed row does
    // not change any invalid count
    const holder = this.container;
    // an element that sends nothing is not in its container's invalid count, so its validity changes nothing above
    if (holder && this.countsInContainer) {
      tx.touch(holder);
      holder.childValidityChanged(newValid);
      tx.markValidityDirty(holder);
    }
    this.boundActions?.trigger(ValidChangedAction, this, newValid, oldValid);
  }

  validate(revalidate: boolean = false) {
    transactional((tx) => {
      if (revalidate) this.boundActions?.triggerEager(this, this.contribution, this.contribution);
      tx.markValidityDirty(this);
    });
  }

  /**
   * True while no error of the element counts towards validity: every error of origin `'validator'` counts, and an
   * error of another origin counts where its rule's `validEffect` is true (see `ErrorPolicy`).
   */
  get valid() {
    // reads the slot directly: the errors getter adds the element to an open transaction, and reading validity
    // changes nothing a rollback has to restore
    return this.ownErrorsValid(this.#state.errors);
  }

  get fullValue(): T {
    return this.value;
  }

  /** Compares `value`, not `fullValue`: an edit of an element that is not sent does not count. */
  get isChanged(): boolean {
    return !isEqual(this.value, this.originalValue);
  }

  /**
   * Sets up a new element as a binding of `source`: it records the declaration, copies the extended properties of
   * `source`, uses the actions `source` has, and runs the eager ones over the value it was built with. Extended
   * properties in `overrides` are written over the copied ones before the eager pass, so an action that reads one
   * sees the binding's final value. The actions are the same instances `source` holds, and each is bound to this
   * element (`boundToBinding`), so an action serving several bindings has a reference to each of them.
   */
  protected boundFrom(source: FieldBase<any, X>, newValue: any, oldValue: any, overrides?: object): void {
    if (overrides) refuseEnabled(overrides);
    this.#raw.declaration = source.declaration;
    const extended: Partial<X> = { ...source.extra, ...(overrides && this.extendedOf(overrides)) };
    if (!isEmpty(extended)) this.setExtendedValues(extended);
    const declaration = this.declaration;
    declaration.noteBinding(this);
    // the binding uses the declaration's map itself, not a copy, so a rule registered on the declaration after this
    // binding was made reaches it too. A declaration with nothing registered has no map; the map it creates later
    // is assigned to this element then
    const actions = declaration._actions;
    if (!actions) return;
    this._actions = actions;
    actions.bindTo(this);
    // the construction recorded no baseline for listeners, because the element had none at that point
    this.recordAnnounced();
    actions.triggerEager(this, newValue, oldValue);
  }

  /**
   * Registers the actions a constructor received in its parameters without running the eager ones; the constructor
   * runs them once over the finished value.
   */
  protected registerInitialActions(actions: FieldActionBase[]): void {
    actions.forEach((action) => {
      this.actions.register(action);
      action.boundToBinding(this);
    });
  }

  registerAction(action: FieldActionBase): this {
    return this.registerKeepingBaseline(action);
  }

  /**
   * Registers `action` so that `before` wraps it: `before` calls it through the `supr` argument. This adds an
   * action to an existing chain inside a handler that is already registered, which registration order alone cannot
   * do. `before` must be registered on this element under the same identifier.
   */
  registerActionBefore(action: FieldActionBase, before: FieldActionBase): this {
    return this.registerKeepingBaseline(action, before);
  }

  /** Registers `action`, wrapped by `before` if given, in a transaction. */
  private registerKeepingBaseline(action: FieldActionBase, before?: FieldActionBase): this {
    transactional((tx) => {
      // the baseline of a change the transaction has yet to announce is kept: the element is already enrolled to
      // announce that change, and moving the baseline to the current value would cancel the announcement
      if (!tx.willAnnounceValue(this)) this.refreshPreviousValue();
      this.register(tx, action, before);
    });
    return this;
  }

  /**
   * Unregisters `action` from this element and returns whether it was registered. The registration is shared with
   * the element's declaration and every binding made from it, so the action is removed from all of them; elements
   * of other declarations that the same instance is registered on keep it. A validator removes the errors it put on
   * the elements it is removed from, so their validity reflects only the remaining validators.
   */
  unregisterAction(action: FieldActionBase): boolean {
    let dropped = false;
    transactional((tx) => {
      const actions = this.boundActions;
      if (!actions) return;
      const previous = actions.registrations;
      dropped = actions.unregister(action);
      if (dropped) this.releaseFromBindings(tx, actions, [action], previous);
    });
    return dropped;
  }

  /**
   * Releases `released`, already unregistered from `actions`, from the declaration and every binding made from it,
   * and registers an undo that restores `previous`, the registrations before the release. The restore keeps the
   * handlers' order and a duplicate registration of an instance. Each release names the element, because the same
   * instance stays registered on elements of other declarations; a validator removes the errors it put on it.
   */
  private releaseFromBindings(
    tx: Transaction,
    actions: ActionsMap,
    released: FieldActionBase[],
    previous: readonly FieldActionBase[],
  ): void {
    const elements = this.boundElements;
    tx.whenRolledBack(() => {
      actions.restore(previous);
      released.forEach((action) => elements.forEach((element) => action.boundToBinding(element)));
    });
    released.forEach((action) => elements.forEach((element) => action.unregisterFrom(element)));
  }

  /**
   * Registers `action` on the declaration, binds it to the existing bindings and registers an undo for a rollback.
   * The registration is not in the state slots the snapshot covers, so it registers its own undo, before any call
   * that can throw: a registration that fails part way is undone with the transaction.
   */
  private register(tx: Transaction, action: FieldActionBase, before?: FieldActionBase): void {
    const actions = this.actions;
    this.releaseAbandoned(actions);
    const previous = actions.registrations;
    const elements = this.boundElements;
    tx.whenRolledBack(() => {
      // only a registration that was made is released: one the map refused added nothing, and an instance that was
      // already registered keeps what it put on the elements
      const added = actions.registrations.includes(action) && !previous.includes(action);
      actions.restore(previous);
      if (added) elements.forEach((element) => action.unregisterFrom(element));
    });
    actions.register(action, before);
    // the action is registered on the declaration, so it applies to every binding made from it, existing and future.
    // An eager action runs over each existing binding's value immediately; its whole handler chain runs, because
    // actions registered before it may wrap it and its own `supr` calls them.
    elements.forEach((element) => {
      action.boundToBinding(element);
      if (action.eager) {
        // records the value the action runs over as the one a container's validators last ran over
        element.#raw.validatedValue = element.contribution;
        actions.triggerEagerFor(action.classIdentifier, element, element.contribution, element.originalValue);
      }
    });
  }

  /**
   * Asks the actions of `actions` to release themselves if abandoned (see `ReleaseIfAbandoned`), if a minute or more
   * has passed since the last time. A map is checked only when an action is registered on it, with no timer.
   */
  private releaseAbandoned(actions: ActionsMap): void {
    const now = Date.now();
    const releasedAt = abandonedReleasedAt.get(actions);
    if (releasedAt !== undefined && now - releasedAt < SWEEP_INTERVAL) return;
    abandonedReleasedAt.set(actions, now);
    if (releasedAt === undefined) return;
    actions.registrations.forEach((registered) => (registered as any)[ReleaseIfAbandoned]?.());
  }

  triggerAction<T2 extends FieldActionBase>(
    actionClass: (abstract new (...args: any[]) => T2) & { classIdentifier: symbol },
    ...params: any[]
  ): any {
    // an element with no map has nothing registered, and ActionsMap.trigger returns null in that case
    const actions = this.boundActions;
    return actions ? actions.trigger(actionClass, this, ...params) : null;
  }

  clearValidators(): void {
    transactional((tx) => {
      tx.touch(this);
      const actions = this.boundActions;
      if (actions) {
        const previous = actions.registrations;
        const validators = actions.validators;
        validators.forEach((validator) => actions.unregister(validator));
        this.releaseFromBindings(tx, actions, validators, previous);
      }
      this.errors = [];
      // the errors are cleared before the recomputation, so the commit computes validity over the cleared state and
      // the change follows the usual path: ValidChangedAction fires and the parent recomputes its validity
      this.validate();
    });
  }
}

declare module '@vue/reactivity' {
  /**
   * An element carries __v_skip, so ref() and reactive() hold it as it is. Listing it here makes their types do the
   * same: `ref([action])` is a `Ref<Action[]>` and `reactive({ form }).form` is the form's own type, where Vue's
   * unwrapping would otherwise produce a structural copy of the class without its non-public members.
   */
  export interface RefUnwrapBailTypes {
    dynamicformsElement: FieldBase<any, any>;
  }
}

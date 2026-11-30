import type { FieldBase } from './field-base';
import { installDevtools } from './plugins/devtools/api';
import type { Transaction } from './transaction';

/** The key of the `Field` method that implements `PluginContext.changeInPlace`; see `Omitted` in element-state.ts. */
export const ChangeInPlace = Symbol('Field.changeInPlace');

/** What `installPlugin()` passes to a plugin's `setup()`. */
export interface PluginContext {
  /**
   * Makes a write into the value a field holds a change of the field. It opens a transaction, or joins the open one,
   * and in it:
   *
   * 1. where this is the first such write since the field's last announcement, records `copy()` as the old value;
   * 2. calls `write()`;
   * 3. registers `undo()` for a rollback;
   * 4. runs the field's validators and enrols the field, so the commit fires `ValueChangedAction` with the value
   *    the field holds and the recorded old value.
   *
   * `element` is a `Field`; any other element throws a `TypeError`.
   */
  changeInPlace(element: FieldBase, write: () => void, undo: () => void, copy: () => unknown): void;
  /**
   * True for an element that is part of another element's definition: a binding (an element built by `bind()`,
   * such as a row of a `List`) or a `List`'s item template.
   */
  isInternal(element: FieldBase): boolean;
}

/**
 * A plugin. Every hook is optional. The value hooks of the installed plugins run as a pipeline in the order of
 * installation: the first receives the value being written, each following one receives the previous one's result,
 * and the last result is stored.
 */
export interface Plugin {
  /** Called once by `installPlugin()`, with the context the plugin's other hooks use. */
  setup?(context: PluginContext): void;
  /**
   * Called on every write of the value a `Field` holds: construction, the `value` setter and `rebind()`. A rollback
   * restores the stored value without calling it. `ValueChangedAction` and `field.value` receive the stored value.
   */
  onSetValue?(value: unknown, element: FieldBase): unknown;
  /** Called on every write of `originalValue` of any element, a container's included. */
  onSetOriginalValue?(value: unknown, element: FieldBase): unknown;
  /**
   * Called at the start of every element's construction, before its parameters are applied. `binding` is true for
   * an element `bind()` builds, a row of a `List` included. The hooks run in the order of installation.
   */
  onElementCreated?(element: FieldBase, binding: boolean): void;
  /**
   * Called when a container takes `element` as its member, once the transaction that took it commits. Not called
   * where the transaction is rolled back.
   */
  onElementAdopted?(element: FieldBase): void;
  /**
   * Called with no arguments after every committed transaction, once its changes are announced and the handlers that
   * wrote during the commit have run. Not called after a rollback. A hook per event would receive the events of a
   * commit that a later handler rolls back.
   */
  onCommit?(): void;
}

const installed: Plugin[] = [];
let valueHooks: Plugin[] = [];
let originalValueHooks: Plugin[] = [];
let createdHooks: Plugin[] = [];
let adoptedHooks: Plugin[] = [];
let commitHooks: Plugin[] = [];

/** the item templates of the lists built so far */
const itemTemplates = new WeakSet<FieldBase>();
/** greater than zero while bind() constructs an element */
let bindingDepth = 0;

const context: PluginContext = {
  changeInPlace(element, write, undo, copy) {
    const target = element as unknown as Partial<Record<typeof ChangeInPlace, (...args: unknown[]) => void>>;
    const change = target[ChangeInPlace];
    if (typeof change !== 'function') throw new TypeError('changeInPlace: the element is not a Field');
    change.call(element, write, undo, copy);
  },
  isInternal(element) {
    return element.declaration !== element || itemTemplates.has(element);
  },
};

function collect() {
  valueHooks = installed.filter((plugin) => plugin.onSetValue);
  originalValueHooks = installed.filter((plugin) => plugin.onSetOriginalValue);
  createdHooks = installed.filter((plugin) => plugin.onElementCreated);
  adoptedHooks = installed.filter((plugin) => plugin.onElementAdopted);
  commitHooks = installed.filter((plugin) => plugin.onCommit);
}

/**
 * Installs `plugin` for every element, including the ones already built: a hook runs on the next write. A plugin
 * installed twice runs twice. Returns a function that uninstalls it; values stored while it was installed are kept
 * as they are. Where `setup` throws, the plugin is not installed and the exception is rethrown.
 */
export function installPlugin(plugin: Plugin): () => void {
  installed.push(plugin);
  collect();
  const uninstall = () => {
    const index = installed.lastIndexOf(plugin);
    if (index < 0) return;
    installed.splice(index, 1);
    collect();
  };
  try {
    plugin.setup?.(context);
  } catch (error) {
    uninstall();
    throw error;
  }
  return uninstall;
}

/** The value a `Field` stores for `value`: the result of the installed `onSetValue` pipeline. */
export function pipeValue<T>(element: FieldBase, value: T): T {
  let result: unknown = value;
  for (const plugin of valueHooks) result = plugin.onSetValue!(result, element);
  return result as T;
}

/** The value an element stores for `originalValue`: the result of the installed `onSetOriginalValue` pipeline. */
export function pipeOriginalValue<T>(element: FieldBase, value: T): T {
  let result: unknown = value;
  for (const plugin of originalValueHooks) result = plugin.onSetOriginalValue!(result, element);
  return result as T;
}

/** Constructs an element as a binding: `onElementCreated` receives `binding` true for it. */
export function asBinding<R>(build: () => R): R {
  bindingDepth++;
  try {
    return build();
  } finally {
    bindingDepth--;
  }
}

/** Records a list's item template, which `PluginContext.isInternal` reports. */
export function noteItemTemplate(element: FieldBase): void {
  itemTemplates.add(element);
}

/** Runs the `onElementCreated` hooks. */
export function elementCreated(element: FieldBase): void {
  // the devtools plugin is installed on the first element built in development, not by the application: modules that
  // build global state run before the entry module's code, and an installation there would miss that state. The
  // condition is written out so that a production build drops the call and, with it, the devtools modules
  if (process.env.NODE_ENV !== 'production') installDevtools();
  const binding = bindingDepth > 0;
  for (const plugin of createdHooks) plugin.onElementCreated!(element, binding);
}

/** Runs the `onElementAdopted` hooks once `tx` commits; nothing is registered while no plugin has the hook. */
export function elementAdopted(tx: Transaction, element: FieldBase): void {
  if (adoptedHooks.length === 0) return;
  tx.whenCommitted(() => {
    for (const plugin of adoptedHooks) plugin.onElementAdopted!(element);
  });
}

/** Runs the `onCommit` hooks. */
export function committed(): void {
  for (const plugin of commitHooks) plugin.onCommit!();
}

import { vi } from 'vitest';
import { watch } from 'vue';

import { Action } from '../action';
import {
  ExecuteAction,
  RejectAction,
  SubmitAction,
  CommandException,
  SubmitFailedException,
  SubmitRefusedException,
} from '../actions';
import { BeginValidating } from '../element-state';
import { Field } from '../field';
import { type FieldBase } from '../field-base';
import { Group } from '../group';
import { List } from '../list';
import { Validators } from '../validators';

/** starts and ends asynchronous validation runs on an element through the internal API, one run per call */
const runs = new Map<object, (() => void)[]>();
const beginValidating = (element: any) => {
  if (!runs.has(element)) runs.set(element, []);
  runs.get(element)!.push(element[BeginValidating]());
};
const endValidating = (element: any) => runs.get(element)?.pop()?.();

describe('an action sends nothing', () => {
  it('is left out of value and fullValue', () => {
    const form = new Group({ name: new Field({ value: 'a' }), save: new Action({ value: { label: 'Save' } }) });

    expect(form.value).toEqual({ name: 'a' });
    expect(form.fullValue).toEqual({ name: 'a' });
  });

  it('does not change the container when its label changes', () => {
    const save = new Action({ value: { label: 'Save' } });
    const form = new Group({ name: new Field({ value: 'a' }), save });

    save.label = 'Saving';

    expect(form.isChanged).toBe(false);
    expect(save.isChanged).toBe(true);
  });
});

describe('a container of actions sends nothing', () => {
  it('is left out where all its members are actions, and sends where one is not', () => {
    const form = new Group({
      name: new Field({ value: 'a' }),
      bar: new Group({ save: new Action(), cancel: new Action() }),
      empty: new Group({}),
      mixed: new Group({ note: new Field({ value: 'n' }), save: new Action() }),
    });

    expect(form.value).toEqual({ name: 'a', empty: {}, mixed: { note: 'n' } });
    expect(form.fullValue).toEqual({ name: 'a', empty: {}, mixed: { note: 'n' } });
  });
});

describe('an action keeps its value when its group is assigned or rebound', () => {
  it('is not reached by a null assignment or rebind', () => {
    const form = new Group({ name: new Field({ value: 'a' }), save: new Action({ value: { label: 'Save' } }) });

    form.value = null;
    expect(form.fields.save.label).toBe('Save');
    form.rebind(null);
    expect(form.fields.save.label).toBe('Save');
    expect(form.fields.name.value).toBe(null);
  });
});

describe('defaultConfirm and defaultReject', () => {
  it('read the flags from the value, false where they are not set', () => {
    const yes = new Action({ value: { label: 'Yes', defaultConfirm: true } });
    const plain = new Action({ value: { label: 'Plain' } });

    expect([yes.defaultConfirm, yes.defaultReject]).toEqual([true, false]);
    expect([plain.defaultConfirm, plain.defaultReject]).toEqual([false, false]);
  });
});

describe('executable', () => {
  it('is true for an enabled, shown, idle action', () => {
    expect(new Action().executable).toBe(true);
  });

  it('is false while the action is disabled, not fully visible or running', async () => {
    let settle: (value: unknown) => void = () => null;
    const action = new Action({ actions: [new ExecuteAction(() => new Promise((resolve) => (settle = resolve)))] });

    action.access = 'disabled';
    expect(action.executable).toBe(false);
    action.access = 'editable';
    action.visibility = 'hidden';
    expect(action.executable).toBe(false);
    action.visibility = 'full';

    const running = action.execute();
    expect(action.executable).toBe(false);
    settle(null);
    await running;
    expect(action.executable).toBe(true);
  });

  it('is false while a handler returns false from canExecute, and follows it reactively', () => {
    const field = new Field({ value: '' });
    class WhenFilled extends ExecuteAction {
      canExecute() {
        return field.value !== '';
      }
    }
    const action = new Action({ actions: [new WhenFilled((f, supr, params) => supr(f, params))] });
    const seen: boolean[] = [];
    watch(
      () => action.executable,
      (executable) => seen.push(executable),
      { flush: 'sync' },
    );

    expect(action.executable).toBe(false);
    field.value = 'x';
    expect(seen).toEqual([true]);
  });
});

const holder = (action: FieldBase) => action.parent;
const ran = (log: string[], name: string) => new ExecuteAction(() => log.push(name));

describe('Container.confirm() and reject()', () => {
  it('execute the action whose SubmitAction or RejectAction targets the container, before a flagged one', async () => {
    const log: string[] = [];
    const sent: unknown[] = [];
    const form = new Group({
      name: new Field({ value: 'a' }),
      ok: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'ok')] }),
      bar: new Group({
        save: new Action({
          actions: [
            new SubmitAction(
              (a) => a.parent?.parent,
              (value) => {
                sent.push(value);
              },
            ),
          ],
        }),
        cancel: new Action({ actions: [new RejectAction((a) => a.parent?.parent)] }),
      }),
    });
    form.fields.name.value = 'b';

    const result = await form.confirm();
    expect(sent).toEqual([{ name: 'b' }]);
    expect(result).toMatchObject({ action: form.fields.bar.fields.save, sent: { name: 'b' } });
    expect(log).toEqual([]);

    form.fields.name.value = 'c';
    await form.reject();
    expect(form.fields.name.value).toBe('a');
  });

  it('then a flagged action among the direct members, then the only flagged one below', async () => {
    const log: string[] = [];
    const direct = new Group({
      section: new Group({ deep: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'deep')] }) }),
      top: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'top')] }),
    });
    const deepOnly = new Group({
      name: new Field({ value: '' }),
      bar: new Group({ no: new Action({ value: { defaultReject: true }, actions: [ran(log, 'no')] }) }),
    });

    await direct.confirm();
    await deepOnly.reject();

    expect(log).toEqual(['top', 'no']);
  });

  it('execute nothing where two candidates qualify in the same step', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log: string[] = [];
    const form = new Group({
      a: new Group({ yes: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'a')] }) }),
      b: new Group({ yes: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'b')] }) }),
    });

    expect(form.confirm()).toBeUndefined();
    expect(log).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('count only shown actions, and execute nothing where the candidate is not executable', () => {
    const log: string[] = [];
    const form = new Group({
      create: new Action({ value: { defaultConfirm: true }, visibility: 'suppress', actions: [ran(log, 'create')] }),
      save: new Action({ value: { defaultConfirm: true }, access: 'disabled', actions: [ran(log, 'save')] }),
      deeper: new Group({ other: new Action({ value: { defaultConfirm: true }, actions: [ran(log, 'other')] }) }),
    });

    expect(form.confirm()).toBeUndefined();
    expect(log).toEqual([]);
  });

  it('pass the params to execute()', async () => {
    const params: unknown[] = [];
    const form = new Group({
      yes: new Action({ value: { defaultConfirm: true }, actions: [new ExecuteAction((f, s, p) => params.push(p))] }),
    });

    await form.confirm({ source: 'enter' });

    expect(params).toEqual([{ source: 'enter' }]);
  });

  it('return undefined where nothing qualifies', () => {
    expect(new Group({ name: new Field({ value: '' }) }).confirm()).toBeUndefined();
    expect(new List(new Group({ a: new Field() })).reject()).toBeUndefined();
  });
});

describe('SubmitAction', () => {
  it('sends the target value, rebinds to the result and resolves with a SubmitResult', async () => {
    const handler = vi.fn(async (value: { name: string }) => ({ name: `${value.name}!` }));
    const form = new Group({
      name: new Field({ value: 'Ada' }),
      save: new Action({ value: { label: 'Save' }, actions: [new SubmitAction(holder, handler)] }),
    });
    form.fields.name.value = 'Grace';

    const result = await form.fields.save.execute();

    expect(handler).toHaveBeenCalledWith({ name: 'Grace' }, form);
    expect(result).toEqual({ action: form.fields.save, sent: { name: 'Grace' }, received: { name: 'Grace!' } });
    expect(form.fields.name.value).toBe('Grace!');
    expect(form.isChanged).toBe(false);
  });

  it('leaves the target as it is where rebind is false or the result is undefined', async () => {
    const form = new Group({
      name: new Field({ value: 'Ada' }),
      save: new Action({ actions: [new SubmitAction(holder, () => ({ name: 'other' }), { rebind: false })] }),
      send: new Action({ actions: [new SubmitAction(holder, () => undefined)] }),
    });
    form.fields.name.value = 'Grace';

    await form.fields.save.execute();
    await form.fields.send.execute();

    expect(form.fields.name.value).toBe('Grace');
    expect(form.isChanged).toBe(true);
  });

  it.each([
    [undefined, true],
    ['touch', true],
    ['disable', false],
  ] as const)(
    'refuses an invalid target with invalid %s: resolves with SubmitRefusedException, touched %s',
    async (invalid, touched) => {
      const handler = vi.fn();
      const form = new Group({
        name: new Field({ value: '', validators: [new Validators.Required()] }),
        note: new Field({ value: '' }),
        save: new Action({ actions: [new SubmitAction(holder, handler, { invalid })] }),
      });

      const result = await form.fields.save.execute();

      expect(result).toBeInstanceOf(SubmitRefusedException);
      expect((result as SubmitRefusedException).reason).toBe('invalid');
      // a refusal and a failure share CommandException, and a refusal is not a failure of the handler
      expect(result).toBeInstanceOf(CommandException);
      expect(result).not.toBeInstanceOf(SubmitFailedException);
      expect(handler).not.toHaveBeenCalled();
      expect(form.fields.name.touched).toBe(touched);
      expect(form.fields.note.touched).toBe(touched);
    },
  );

  it('waits for a validation in progress before it reads validity', async () => {
    let settle: (errors: null) => void = () => null;
    const handler = vi.fn();
    const name = new Field({
      value: 'a',
      validators: [new Validators.Validator(() => new Promise((r) => (settle = r)))],
    });
    const form = new Group({ name, save: new Action({ actions: [new SubmitAction(holder, handler)] }) });

    const running = form.fields.save.execute();
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();

    settle(null);
    await running;
    expect(handler).toHaveBeenCalledWith({ name: 'a' }, form);
  });

  it('resolves with SubmitFailedException carrying the handler error, and leaves the target as it is', async () => {
    const failing = new SubmitAction(holder, async () => {
      throw new Error('offline');
    });
    const form = new Group({ name: new Field({ value: 'Ada' }), save: new Action({ actions: [failing] }) });
    form.fields.name.value = 'Grace';

    const result = await form.fields.save.execute();

    expect(result).toBeInstanceOf(SubmitFailedException);
    expect(result).toBeInstanceOf(CommandException);
    expect((result.cause as Error).message).toBe('offline');
    expect(form.fields.name.value).toBe('Grace');
  });

  it.each(['the same action', 'another action on the same target', 'a container above', 'an element below'])(
    'refuses execute() while %s submits, and accepts one after it',
    async (where) => {
      let settle: (value: unknown) => void = () => null;
      const handler = vi.fn().mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
      const other = vi.fn();
      const form = new Group({
        club: new Group({
          name: new Field({ value: 'a' }),
          save: new Action({
            actions: [new SubmitAction(holder, where === 'a container above' ? other : handler, { lock: false })],
          }),
          saveAndClose: new Action({ actions: [new SubmitAction(holder, other)] }),
        }),
        save: new Action({
          actions: [new SubmitAction(holder, where === 'a container above' ? handler : other, { lock: false })],
        }),
      });
      const club = form.fields.club.fields;
      const [first, second] = {
        'the same action': [club.save, club.save],
        'another action on the same target': [club.save, club.saveAndClose],
        'a container above': [form.fields.save, club.save],
        'an element below': [club.save, form.fields.save],
      }[where]!;

      const running = first.execute();
      await Promise.resolve();
      const refused = await second.execute();
      settle(undefined);
      await running;

      expect(refused).toBeInstanceOf(SubmitRefusedException);
      expect(refused.reason).toBe('running');
      expect(handler).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      expect(await second.execute()).not.toBeInstanceOf(CommandException);
    },
  );

  it('submits an element given directly', async () => {
    const handler = vi.fn();
    const address = new Group({ city: new Field({ value: 'Kranj' }) });
    const form = new Group({ address, save: new Action({ actions: [new SubmitAction(address, handler)] }) });

    await form.fields.save.execute();

    expect(handler).toHaveBeenCalledWith({ city: 'Kranj' }, address);
  });

  it.each([
    [undefined, true],
    ['touch', true],
    ['disable', false],
  ] as const)(
    'with invalid %s, is executable on an invalid, validating or uploading target, or while another action runs: %s',
    async (invalid, enabled) => {
      let finish: () => void = () => null;
      let upload: () => void = () => null;
      const form = new Group({
        name: new Field({ value: '', validators: [new Validators.Required()] }),
        save: new Action({ actions: [new SubmitAction(holder, () => undefined, { invalid })] }),
        lookup: new Action({ actions: [new ExecuteAction(() => new Promise<void>((r) => (finish = r)))] }),
      });

      expect(form.fields.save.executable).toBe(enabled);
      form.fields.name.value = 'x';
      expect(form.fields.save.executable).toBe(true);
      beginValidating(form.fields.name);
      expect(form.fields.save.executable).toBe(enabled);
      endValidating(form.fields.name);
      const uploading = form.fields.name.keepPending(new Promise<void>((r) => (upload = r)));
      expect(form.fields.save.executable).toBe(enabled);
      upload();
      await uploading;
      const looking = form.fields.lookup.execute();
      expect(form.fields.save.executable).toBe(enabled);
      finish();
      await looking;
      expect(form.fields.save.executable).toBe(true);
    },
  );

  it.each(
    ([undefined, 'touch', 'disable'] as const).flatMap((invalid) =>
      ['the same target', 'a container above', 'an element below'].map((where) => [invalid, where] as const),
    ),
  )(
    'with invalid %s, is not executable while another action submits %s, and executes after it',
    async (invalid, where) => {
      let settle: () => void = () => null;
      const answered = new Promise<void>((r) => (settle = r));
      // lock false, so the running submit does not disable the other action through effectiveAccess
      const running = (target: (action: FieldBase) => FieldBase | undefined) =>
        new Action({ actions: [new SubmitAction(target, () => answered, { lock: false })] });
      const other = (target: (action: FieldBase) => FieldBase | undefined) =>
        new Action({ actions: [new SubmitAction(target, () => undefined, { invalid })] });
      const form = new Group({
        club: new Group({
          name: new Field({ value: 'Ada' }),
          save: where === 'a container above' ? other(holder) : running(holder),
        }),
        save:
          where === 'a container above'
            ? running(holder)
            : other(where === 'the same target' ? (action) => (action.parent as Group).fields.club : holder),
      });
      const [first, second] =
        where === 'a container above'
          ? [form.fields.save, form.fields.club.fields.save]
          : [form.fields.club.fields.save, form.fields.save];

      expect(second.executable).toBe(true);
      const submitting = first.execute();
      expect(second.executable).toBe(false);
      settle();
      await submitting;
      expect(second.executable).toBe(true);
    },
  );

  it('is not executable where the target callback returns no element', () => {
    expect(new Action({ actions: [new SubmitAction(holder, () => undefined)] }).executable).toBe(false);
  });

  describe('locks the target while the handler runs', () => {
    const pendingSubmit = () => {
      let settle: (value: unknown) => void = () => null;
      let fail: (error: unknown) => void = () => null;
      const handler = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            settle = resolve;
            fail = reject;
          }),
      );
      return { handler, settle: (value: unknown) => settle(value), fail: (error: unknown) => fail(error) };
    };

    it('makes an editable target readonly, keeps its value, validity and isChanged, and restores it', async () => {
      const { handler, settle } = pendingSubmit();
      const form = new Group({
        name: new Field({ value: 'Ada', validators: [new Validators.Required()] }),
        save: new Action({ actions: [new SubmitAction(holder, handler)] }),
      });
      form.fields.name.value = 'Grace';

      const running = form.fields.save.execute();
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());

      expect(form.access).toBe('readonly');
      expect(form.fields.name.effectiveAccess).toBe('readonly');
      expect(form.fields.name.effectiveEnabled).toBe(false);
      expect(form.value).toEqual({ name: 'Grace' });
      expect(form.valid).toBe(true);
      expect(form.isChanged).toBe(true);

      settle({ name: 'Grace' });
      await running;
      expect(form.access).toBe('editable');
      expect(form.fields.name.effectiveEnabled).toBe(true);
      expect(form.isChanged).toBe(false);
    });

    it('restores the target where the handler fails', async () => {
      const { handler, fail } = pendingSubmit();
      const form = new Group({
        name: new Field({ value: 'Ada' }),
        save: new Action({ actions: [new SubmitAction(holder, handler)] }),
      });

      const running = form.fields.save.execute();
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());
      fail(new Error('offline'));

      expect(await running).toBeInstanceOf(SubmitFailedException);
      expect(form.access).toBe('editable');
    });

    it('does not lock a refused submit', async () => {
      const form = new Group({
        name: new Field({ value: '', validators: [new Validators.Required()] }),
        save: new Action({ actions: [new SubmitAction(holder, vi.fn())] }),
      });
      const accessWrites = vi.fn();
      watch(() => form.access, accessWrites, { flush: 'sync' });

      await form.fields.save.execute();

      expect(accessWrites).not.toHaveBeenCalled();
    });

    it('runs no validator because of the lock', async () => {
      const { handler, settle } = pendingSubmit();
      const check = vi.fn(() => null);
      const form = new Group({
        name: new Field({ value: 'Ada', validators: [new Validators.Validator(check)] }),
        address: new Group({ city: new Field({ value: 'Kranj', validators: [new Validators.Validator(check)] }) }),
        save: new Action({ actions: [new SubmitAction(holder, handler)] }),
      });
      check.mockClear();

      const running = form.fields.save.execute();
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());
      settle(undefined);
      await running;

      expect(check).not.toHaveBeenCalled();
    });

    it('leaves a target that is not editable as it is', async () => {
      const handler = vi.fn(() => {
        expect(form.access).toBe('readonly');
        return undefined;
      });
      const form = new Group(
        { name: new Field({ value: 'Ada' }), save: new Action({ actions: [new SubmitAction(holder, handler)] }) },
        { access: 'readonly' },
      );

      await form.fields.save.execute();

      expect(handler).toHaveBeenCalled();
      expect(form.access).toBe('readonly');
    });

    it('keeps an access written while the handler runs', async () => {
      const { handler, settle } = pendingSubmit();
      const form = new Group({
        name: new Field({ value: 'Ada' }),
        save: new Action({ actions: [new SubmitAction(holder, handler)] }),
      });

      const running = form.fields.save.execute();
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());
      form.access = 'disabled-null';
      settle(undefined);
      await running;

      expect(form.access).toBe('disabled-null');
    });

    it('does not lock where lock is false', async () => {
      const handler = vi.fn(() => {
        expect(form.access).toBe('editable');
        return undefined;
      });
      const form = new Group({
        name: new Field({ value: 'Ada' }),
        save: new Action({ actions: [new SubmitAction(holder, handler, { lock: false })] }),
      });

      await form.fields.save.execute();

      expect(handler).toHaveBeenCalled();
    });
  });
});

describe('RejectAction', () => {
  it('rebinds the target to its originalValue, whatever its validity', async () => {
    const form = new Group({
      name: new Field({ value: 'Ada', validators: [new Validators.MinLength(3)] }),
      cancel: new Action({ actions: [new RejectAction(holder)] }),
    });
    form.fields.name.value = 'x';
    form.fields.name.touched = true;

    expect(form.fields.cancel.executable).toBe(true);
    await form.fields.cancel.execute();

    expect(form.fields.name.value).toBe('Ada');
    expect(form.fields.name.touched).toBe(false);
    expect(form.isChanged).toBe(false);
  });
});

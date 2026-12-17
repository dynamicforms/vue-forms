import { vi } from 'vitest';
import { nextTick, watch } from 'vue';

import {
  Action,
  ConditionalAccessAction,
  ConditionalVisibilityAction,
  ExecuteAction,
  Field,
  Group,
  List,
  Operator,
  RejectAction,
  Statement,
  SubmitAction,
  SubmitFailedException,
  SubmitRefusedException,
  transaction,
  ValidationError,
  Validators,
} from '../index';

/**
 * Every scenario that depends on an answer of the application or a server runs with each timing such an answer has
 * in real use: at once (a synchronous value, or an already-resolved promise), on the next macrotask, later than any
 * animation or debounce, and failing with each of these timings.
 */

const LATER_THAN_ANIMATIONS_MS = 350;

const TIMINGS = ['sync', 'resolved', 'macrotask', 'delayed'] as const;
type Timing = (typeof TIMINGS)[number];
/** the timings of an answer that must be a promise */
const ASYNC_TIMINGS = ['resolved', 'macrotask', 'delayed'] as const;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * The answer `produce` gives, delivered with `timing`; an exception thrown by `produce` is thrown synchronously
 * (`sync`) or rejects the returned promise with the same timing.
 */
function answer<T>(timing: Timing, produce: () => T): T | Promise<T> {
  switch (timing) {
    case 'sync':
      return produce();
    case 'resolved':
      try {
        return Promise.resolve(produce());
      } catch (error) {
        return Promise.reject(error);
      }
    case 'macrotask':
      return sleep(0).then(produce);
    case 'delayed':
      return sleep(LATER_THAN_ANIMATIONS_MS).then(produce);
  }
}

/** a check on a server: 'bad' is refused, 'down' cannot be reached */
const remoteCheck = (timing: Timing) =>
  new Validators.Validator<string>((value) =>
    answer(timing, () => {
      if (value === 'down') throw new Error('validation service is down');
      return value === 'bad' ? [new ValidationError('app.taken', {}, 'taken')] : null;
    }),
  );

const codes = (field: { errors: ValidationError[] }) => field.errors.map((error) => error.code);

/** the codes a field shows once the check of `value` has completed */
const expectedCodes = (value: string) => {
  if (value === 'bad') return ['app.taken'];
  if (value === 'down') return ['vue-forms.validation_failed'];
  return [];
};

let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  consoleError.mockRestore();
});

describe('an asynchronous validator answers', () => {
  describe.each(ASYNC_TIMINGS)('%s', (timing) => {
    it.each(['good', 'bad', 'down'])('shows the verdict on %s once the field has settled', async (value) => {
      const form = new Group({
        name: new Field({ value: 'initial', validators: [remoteCheck(timing)] }),
        save: new Action({
          actions: [
            new SubmitAction(
              (action) => action.parent,
              () => undefined,
            ),
          ],
        }),
      });
      await form.settled();

      form.fields.name.value = value;
      expect(form.fields.name.validating).toBe(true);
      expect(form.pending).toBe(true);
      // the submit waits for the validation, so the validation does not disable it
      expect(form.fields.save.executable).toBe(true);
      await form.settled();

      expect(codes(form.fields.name)).toEqual(expectedCodes(value));
      expect(form.valid).toBe(value === 'good');
      expect(form.pending).toBe(false);
      // an invalid form keeps the submit executable: the submit touches it and is refused
      expect(form.fields.save.executable).toBe(true);
    });

    it.each(['good', 'bad', 'down'])('shows the verdict on the initial value %s', async (value) => {
      const form = new Group({ name: new Field({ value, validators: [remoteCheck(timing)] }) });
      expect(form.validating).toBe(true);

      await form.settled();

      expect(codes(form.fields.name)).toEqual(expectedCodes(value));
      expect(form.valid).toBe(value === 'good');
    });

    it.each(['good', 'bad', 'down'])('shows the verdict on a list row added with %s', async (value) => {
      const list = new List(new Field({ value: '', validators: [remoteCheck(timing)] }), { value: [] });

      list.push(value);
      await list.settled();

      expect(codes(list.get(0) as Field)).toEqual(expectedCodes(value));
      expect(list.valid).toBe(value === 'good');
    });
  });

  describe('synchronously', () => {
    it.each(['good', 'bad'])('shows the verdict on %s at once', (value) => {
      const field = new Field({ value: 'initial', validators: [remoteCheck('sync')] });
      field.value = value;
      expect(field.validating).toBe(false);
      expect(codes(field)).toEqual(expectedCodes(value));
    });
  });

  describe.each(TIMINGS.flatMap((first) => TIMINGS.map((second) => [first, second] as const)))(
    'first run %s, newer run %s',
    (first, second) => {
      it.each([
        ['bad', 'good'],
        ['good', 'bad'],
        ['down', 'good'],
        ['good', 'down'],
      ])('keeps the verdict of the newer value: %s then %s', async (older, newer) => {
        const timings = [first, second];
        let call = 0;
        const check = new Validators.Validator<string>((value) => {
          // the construction run is not one of the two
          if (value === 'initial') return null;
          return answer(timings[call++], () => {
            if (value === 'down') throw new Error('validation service is down');
            return value === 'bad' ? [new ValidationError('app.taken', {}, 'taken')] : null;
          });
        });
        const field = new Field({ value: 'initial', validators: [check] });

        field.value = older;
        field.value = newer;
        // settled() waits for the superseded run too, so one that answers after the newer run has answered
        await field.settled();

        expect(codes(field)).toEqual(expectedCodes(newer));
        expect(field.validating).toBe(false);
      });
    },
  );

  describe.each(TIMINGS)('%s, in a transaction', (timing) => {
    it.each(['good', 'bad', 'down'])('applies the verdict on %s once the transaction is committed', async (value) => {
      const field = new Field({ value: 'initial', validators: [remoteCheck(timing)] });
      await field.settled();

      transaction(() => {
        field.value = value;
      });
      await field.settled();

      expect(codes(field)).toEqual(expectedCodes(value));
    });

    it.each(['good', 'bad', 'down'])(
      'keeps the previous verdict when the change to %s is rolled back',
      async (value) => {
        const field = new Field({ value: 'bad', validators: [remoteCheck(timing)] });
        await field.settled();

        transaction((tx) => {
          field.value = value;
          tx.rollback();
        });
        await field.settled();

        expect(field.value).toBe('bad');
        expect(codes(field)).toEqual(['app.taken']);
        expect(field.validating).toBe(false);
      },
    );
  });
});

describe('a synchronous validator fails', () => {
  it('keeps the value the user entered and shows the failure, as a rejected check does', () => {
    const field = new Field({ value: 'initial', validators: [remoteCheck('sync')] });

    field.value = 'down';

    expect(field.value).toBe('down');
    expect(codes(field)).toEqual(['vue-forms.validation_failed']);
    expect(field.valid).toBe(false);
    expect(consoleError).toHaveBeenCalledTimes(1);

    field.value = 'good';
    expect(codes(field)).toEqual([]);
  });

  it('on a list row added with the value, keeps the row and shows the failure', () => {
    const list = new List(new Field({ value: '', validators: [remoteCheck('sync')] }), { value: [] });

    list.push('down');

    expect(list.value).toEqual(['down']);
    expect(codes(list.get(0) as Field)).toEqual(['vue-forms.validation_failed']);
    expect(list.valid).toBe(false);
  });

  it('in a comparison, keeps the value of the compared field and shows the failure', () => {
    const form = new Group({
      password: new Field({ value: 'secret' }),
      repeat: new Field({
        value: 'secret',
        validators: [
          new Validators.CompareTo('password', (mine: string, other: string) => {
            if (other === 'down') throw new Error('comparison failed');
            return mine === other;
          }),
        ],
      }),
    });

    form.fields.password.value = 'down';

    expect(form.fields.password.value).toBe('down');
    expect(codes(form.fields.repeat)).toEqual(['vue-forms.validation_failed']);
    expect(form.valid).toBe(false);
  });

  it('refuses a submit of the value', async () => {
    const handler = vi.fn();
    const form = new Group({
      name: new Field({ value: 'initial', validators: [remoteCheck('sync')] }),
      save: new Action({ actions: [new SubmitAction((action) => action.parent, handler)] }),
    });
    form.fields.name.value = 'down';

    const result = await form.fields.save.execute();

    expect(handler).not.toHaveBeenCalled();
    expect((result as SubmitRefusedException).reason).toBe('invalid');
    expect(form.fields.name.value).toBe('down');
  });

  it('on the initial value, constructs the field with the failure shown', () => {
    const field = new Field({ value: 'down', validators: [remoteCheck('sync')] });

    expect(field.value).toBe('down');
    expect(codes(field)).toEqual(['vue-forms.validation_failed']);
  });
});

describe('a validator answers with a thenable that is not a Promise', () => {
  /** a promise-like answer of another library or realm, settled on the next macrotask */
  const thenable = <T>(produce: () => T): PromiseLike<T> => ({
    then: (onFulfilled, onRejected) => sleep(0).then(produce).then(onFulfilled, onRejected),
  });
  // the validation function's type names Promise; a value of another realm or library passes as one
  const foreign = <T>(produce: () => T) => thenable(produce) as Promise<T>;

  it.each(['good', 'bad', 'down'])('keeps %s written and shows the verdict once it settles', async (value) => {
    const check = new Validators.Validator<string>((checked) =>
      foreign(() => {
        if (checked === 'down') throw new Error('validation service is down');
        return checked === 'bad' ? [new ValidationError('app.taken', {}, 'taken')] : null;
      }),
    );
    const field = new Field({ value: 'initial', validators: [check] });
    await field.settled();

    field.value = value;
    expect(field.value).toBe(value);
    expect(field.validating).toBe(true);
    await field.settled();

    expect(field.value).toBe(value);
    expect(codes(field)).toEqual(expectedCodes(value));
    expect(field.valid).toBe(value === 'good');
  });
});

describe('a SubmitAction waits for the validation in flight', () => {
  describe.each(ASYNC_TIMINGS)('validator answers %s', (timing) => {
    it.each(
      (['execute', 'confirm'] as const).flatMap((entry) => ['good', 'bad', 'down'].map((value) => [entry, value])),
    )('through %s(), submits %s only where the verdict accepts it', async (entry, value) => {
      const handler = vi.fn((sent: unknown) => sent);
      const form = new Group({
        name: new Field({ value: 'initial', validators: [remoteCheck(timing)] }),
        save: new Action({ actions: [new SubmitAction((action) => action.parent, handler)] }),
      });
      await form.settled();

      form.fields.name.value = value;
      // Enter right after typing: confirm() runs the submit while the validation is in flight
      const running = entry === 'execute' ? form.fields.save.execute() : form.confirm();
      expect(running).toBeInstanceOf(Promise);
      const result = await running;

      if (value === 'good') {
        expect(handler).toHaveBeenCalledWith({ name: 'good' }, form);
        expect(result).toMatchObject({ sent: { name: 'good' } });
      } else {
        expect(handler).not.toHaveBeenCalled();
        expect(result).toBeInstanceOf(SubmitRefusedException);
        expect((result as SubmitRefusedException).reason).toBe('invalid');
        expect(form.fields.name.touched).toBe(true);
      }
      // the rebind to the saved record revalidates it
      await form.settled();
      expect(codes(form.fields.name)).toEqual(expectedCodes(value));
      expect(form.access).toBe('editable');
    });
  });
});

describe('a SubmitAction on a field whose server error the user has corrected without leaving it', () => {
  describe.each(ASYNC_TIMINGS)('validator answers %s', (timing) => {
    it('submits on the first confirm()', async () => {
      const handler = vi.fn((sent: unknown) => sent);
      const form = new Group({
        name: new Field({ value: 'initial', validators: [remoteCheck(timing)] }),
        save: new Action({ actions: [new SubmitAction((action) => action.parent, handler)] }),
      });
      await form.settled();
      form.fields.name.errors = [new ValidationError('app.taken', {}, 'taken', 'server')];
      expect(form.valid).toBe(false);

      form.fields.name.value = 'good';
      const result = await form.confirm();

      expect(handler).toHaveBeenCalledWith({ name: 'good' }, form);
      expect(result).toMatchObject({ sent: { name: 'good' } });
    });
  });
});

describe('a SubmitAction confirmed while a new file replaces one the server refused', () => {
  describe.each(
    ASYNC_TIMINGS.flatMap((timing) => (['ok', 'fail'] as const).map((outcome) => [timing, outcome] as const)),
  )('upload answers %s, %s', (timing, outcome) => {
    it.each(['field', 'form'] as const)(
      'submits the new file on the first confirm(), with the server error on the %s',
      async (where) => {
        const handler = vi.fn((sent: unknown) => sent);
        const form = new Group({
          name: new Field({ value: 'Ada' }),
          logo: new Field<string | null>({ value: 'id-old' }),
          save: new Action({
            value: { defaultConfirm: true },
            actions: [new SubmitAction((action) => action.parent, handler)],
          }),
        });
        const logo = form.fields.logo as Field<string | null>;
        (where === 'field' ? logo : form).errors = [new ValidationError('app.too_big', {}, 'too big', 'server')];

        const upload = logo
          .keepPending(
            (
              answer(timing, () => {
                if (outcome === 'fail') throw new Error('upload failed');
                return 'id-new';
              }) as Promise<string>
            ).then((id) => (logo.value = id)),
          )
          .catch(() => undefined);
        const result = await form.confirm();
        await upload;

        if (outcome === 'ok') {
          expect(handler).toHaveBeenCalledTimes(1);
          expect(result).toMatchObject({ sent: { name: 'Ada', logo: 'id-new' } });
        } else {
          // the refused file is still in the form
          expect(handler).not.toHaveBeenCalled();
          expect((result as SubmitRefusedException).reason).toBe('invalid');
          expect(codes(where === 'field' ? logo : form)).toEqual(['app.too_big']);
        }
      },
    );
  });
});

describe('a RejectAction runs while the validation of the edit is in flight', () => {
  describe.each(ASYNC_TIMINGS)('validator answers %s', (timing) => {
    it.each(['bad', 'down'])('puts the record back and drops the verdict on %s', async (value) => {
      const form = new Group({
        name: new Field({ value: 'good', validators: [remoteCheck(timing)] }),
        cancel: new Action({ actions: [new RejectAction((action) => action.parent)] }),
      });
      await form.settled();
      form.fields.name.value = value;
      expect(form.validating).toBe(true);

      await form.fields.cancel.execute();
      await form.settled();

      expect(form.fields.name.value).toBe('good');
      expect(codes(form.fields.name)).toEqual([]);
      expect(form.valid).toBe(true);
      expect(form.isChanged).toBe(false);
    });
  });
});

describe('a SubmitAction handler answers', () => {
  const saveForm = (timing: Timing, outcome: 'ok' | 'fail', received: Record<string, unknown> = { name: 'Saved' }) => {
    const handler = vi.fn(() =>
      answer(timing, () => {
        if (outcome === 'fail') throw new Error('offline');
        return received;
      }),
    );
    const form = new Group({
      name: new Field({ value: 'Ada', validators: [new Validators.Required()] }),
      actions: new Group({
        save: new Action({
          value: { label: 'Save', defaultConfirm: true },
          actions: [new SubmitAction((action) => action.parent?.parent, handler)],
        }),
        cancel: new Action({
          value: { label: 'Cancel', defaultReject: true },
          actions: [new RejectAction((action) => action.parent?.parent)],
        }),
      }),
    });
    form.fields.name.value = 'Grace';
    return { form, save: form.fields.actions.fields.save, handler };
  };

  describe.each(TIMINGS)('%s', (timing) => {
    it('rebinds the form to the saved record and unlocks it', async () => {
      const { form, save, handler } = saveForm(timing, 'ok');

      const running = save.execute();
      expect(save.busy).toBe(true);
      expect(form.pending).toBe(true);
      expect(save.executable).toBe(false);
      const result = await running;

      expect(handler).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ sent: { name: 'Grace' }, received: { name: 'Saved' } });
      expect(form.fields.name.value).toBe('Saved');
      expect(form.isChanged).toBe(false);
      expect(form.access).toBe('editable');
      expect(form.fields.name.effectiveEnabled).toBe(true);
      expect(save.busy).toBe(false);
      expect(form.pending).toBe(false);
      expect(save.executable).toBe(true);
    });

    it('leaves the edit in place and unlocks the form when it fails', async () => {
      const { form, save } = saveForm(timing, 'fail');

      const result = await save.execute();

      expect(result).toBeInstanceOf(SubmitFailedException);
      expect(((result as SubmitFailedException).cause as Error).message).toBe('offline');
      expect(form.fields.name.value).toBe('Grace');
      expect(form.isChanged).toBe(true);
      expect(form.access).toBe('editable');
      expect(form.fields.name.effectiveEnabled).toBe(true);
      expect(save.busy).toBe(false);
      expect(save.executable).toBe(true);
    });

    it('refuses a second submit while the first runs, and accepts one after it', async () => {
      const { save, handler } = saveForm(timing, 'ok');

      const first = save.execute();
      const second = await save.execute();
      await first;
      const third = await save.execute();

      expect(second).toBeInstanceOf(SubmitRefusedException);
      expect((second as SubmitRefusedException).reason).toBe('running');
      expect(third).toMatchObject({ received: { name: 'Saved' } });
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('is awaited by settled(), which resolves once the saved record is bound', async () => {
      const { form, save } = saveForm(timing, 'ok');

      const running = save.execute();
      await form.settled();

      expect(form.pending).toBe(false);
      expect(form.fields.name.value).toBe('Saved');
      expect(form.access).toBe('editable');
      await running;
    });

    it('runs through confirm(), and reject() puts the saved record back', async () => {
      const { form } = saveForm(timing, 'ok');

      await form.confirm();
      form.fields.name.value = 'Linus';
      await form.reject();

      expect(form.fields.name.value).toBe('Saved');
      expect(form.isChanged).toBe(false);
    });

    describe.each(TIMINGS)('and the validator revalidating the saved record answers %s', (validatorTiming) => {
      it.each(['good', 'bad', 'down'])('shows the verdict on the saved %s', async (saved) => {
        const handler = vi.fn(() => answer(timing, () => ({ name: saved })));
        const form = new Group({
          name: new Field({ value: 'initial', validators: [remoteCheck(validatorTiming)] }),
          save: new Action({ actions: [new SubmitAction((action) => action.parent, handler)] }),
        });
        await form.settled();
        form.fields.name.value = 'good';

        const result = await form.fields.save.execute();
        await form.settled();

        expect(result).toMatchObject({ received: { name: saved } });
        expect(form.fields.name.value).toBe(saved);
        expect(form.isChanged).toBe(false);
        expect(codes(form.fields.name)).toEqual(expectedCodes(saved));
        expect(form.access).toBe('editable');
      });
    });
  });
});

describe('an action with its own handler answers', () => {
  describe.each(TIMINGS)('%s', (timing) => {
    it('resolves execute() with the answer and is busy until then', async () => {
      const action = new Action({ actions: [new ExecuteAction(() => answer(timing, () => 'done'))] });

      const running = action.execute();
      expect(action.busy).toBe(true);
      expect(action.executable).toBe(false);

      await expect(running).resolves.toBe('done');
      expect(action.busy).toBe(false);
      expect(action.executable).toBe(true);
    });

    it('rejects execute() with the error and is no longer busy', async () => {
      const action = new Action({
        actions: [
          new ExecuteAction(() =>
            answer(timing, () => {
              throw new Error('offline');
            }),
          ),
        ],
      });

      await expect(action.execute()).rejects.toThrow('offline');
      expect(action.busy).toBe(false);
      expect(action.executable).toBe(true);
    });
  });
});

describe('an upload passed to keepPending() answers', () => {
  const OUTCOMES = ['ok', 'fail'] as const;
  type Outcome = (typeof OUTCOMES)[number];

  /**
   * A form with a required logo in a nested group and a list of attachments. `pick` is what a file input does: it
   * uploads, writes the id into the field and keeps the field pending until then; the upload answers with `timing`
   * and fails where `outcome` is `'fail'`.
   */
  const uploadForm = (timing: Timing, outcome: Outcome, invalid?: 'touch' | 'disable') => {
    const handler = vi.fn((sent: unknown) => answer(timing, () => sent));
    const form = new Group({
      club: new Group({
        name: new Field({ value: 'Ada' }),
        logo: new Field<string | null>({ value: null, validators: [new Validators.Required()] }),
      }),
      attachments: new List(undefined, { value: [{ file: null }] }),
      save: new Action({
        value: { defaultConfirm: true },
        actions: [new SubmitAction((action) => action.parent, handler, { invalid })],
      }),
    });
    const pick = (field: Field<string | null>, name: string, fails = outcome === 'fail') =>
      field.keepPending(
        (
          answer(timing, () => {
            if (fails) throw new Error('upload failed');
            return `id-${name}`;
          }) as Promise<string>
        ).then((id) => (field.value = id)),
      );
    const logo = form.fields.club.fields.logo as Field<string | null>;
    const attachment = form.fields.attachments.get(0)!.fields.file as Field<string | null>;
    return { form, handler, pick, logo, attachment, save: form.fields.save };
  };

  describe.each(ASYNC_TIMINGS.flatMap((timing) => OUTCOMES.map((outcome) => [timing, outcome] as const)))(
    '%s, %s',
    (timing, outcome) => {
      it('keeps the form pending until the upload ends; settled() resolves with its id in the form', async () => {
        const { form, pick, logo, attachment } = uploadForm(timing, outcome);

        const uploads = Promise.allSettled([pick(logo, 'logo'), pick(attachment, 'scan')]);
        expect(form.pending).toBe(true);
        await form.settled();

        const written = outcome === 'ok';
        expect(form.value).toMatchObject({
          club: { logo: written ? 'id-logo' : null },
          attachments: [{ file: written ? 'id-scan' : null }],
        });
        expect(form.pending).toBe(false);
        expect((await uploads).map((settled) => settled.status)).toEqual(
          written ? ['fulfilled', 'fulfilled'] : ['rejected', 'rejected'],
        );
      });

      it.each(['click', 'Enter'] as const)(
        'a %s on Save during the upload waits for it, then submits the id or shows the error',
        async (gesture) => {
          const { form, handler, pick, logo, save } = uploadForm(timing, outcome);

          const upload = pick(logo, 'logo').catch((error: Error) => error.message);
          // the upload does not disable Save
          expect(save.executable).toBe(true);
          const result = await (gesture === 'click' ? save.execute() : form.confirm());

          if (outcome === 'ok') {
            expect(handler).toHaveBeenCalledTimes(1);
            expect(result).toMatchObject({ sent: { club: { name: 'Ada', logo: 'id-logo' } } });
          } else {
            expect(await upload).toBe('upload failed');
            expect(handler).not.toHaveBeenCalled();
            expect(result).toBeInstanceOf(SubmitRefusedException);
            expect((result as SubmitRefusedException).reason).toBe('invalid');
            expect(logo.touched).toBe(true);
            expect(codes(logo)).toEqual(['vue-forms.required']);
          }
          expect(form.access).toBe('editable');
        },
      );

      it('refuses Save and close executed directly while Save waits for the upload', async () => {
        const { handler, pick, logo, save } = uploadForm(timing, outcome);
        const closing = vi.fn();
        const form = save.parent as Group;
        const saveAndClose = new Action({ actions: [new SubmitAction(form, closing)] });

        const upload = pick(logo, 'logo').catch(() => undefined);
        const saving = save.execute();
        expect(saveAndClose.executable).toBe(false);
        const refused = await saveAndClose.execute();
        await Promise.all([saving, upload]);

        expect((refused as SubmitRefusedException).reason).toBe('running');
        expect(closing).not.toHaveBeenCalled();
        expect(handler).toHaveBeenCalledTimes(outcome === 'ok' ? 1 : 0);
        expect(saveAndClose.executable).toBe(true);
      });

      it("with invalid 'disable', disables Save during the upload and enables it on a valid result", async () => {
        const { form, handler, pick, logo, save } = uploadForm(timing, outcome, 'disable');
        logo.value = 'id-old';

        const upload = pick(logo, 'logo').catch(() => undefined);
        expect(save.executable).toBe(false);
        expect(form.confirm()).toBeUndefined();
        await upload;

        // a failed upload leaves the previous id, which is valid
        expect(save.executable).toBe(true);
        await form.confirm();
        expect(handler).toHaveBeenCalledWith(
          expect.objectContaining({ club: { name: 'Ada', logo: outcome === 'ok' ? 'id-logo' : 'id-old' } }),
          form,
        );
      });

      it('waits for every upload of the field, whichever ends first and however it ends', async () => {
        const { form, pick, logo } = uploadForm(timing, outcome);

        const other = outcome === 'ok' ? 'fail' : 'ok';
        const first = pick(logo, 'first').catch(() => 'failed');
        const second = pick(logo, 'second', other === 'fail').catch(() => 'failed');
        await form.settled();

        expect(form.pending).toBe(false);
        expect(await Promise.all([first, second])).toEqual(
          outcome === 'ok' ? ['id-first', 'failed'] : ['failed', 'id-second'],
        );
        expect(logo.value).toBe(outcome === 'ok' ? 'id-first' : 'id-second');
      });

      it('stays pending through a rebind and a rolled-back transaction, and ends with the upload', async () => {
        const { form, pick, logo } = uploadForm(timing, outcome);

        let upload: Promise<unknown> = Promise.resolve();
        transaction((tx) => {
          upload = pick(logo, 'logo').catch(() => undefined);
          tx.rollback();
        });
        form.rebind({ club: { name: 'Grace', logo: null }, attachments: [] });
        expect(form.pending).toBe(true);
        await form.settled();

        expect(logo.value).toBe(outcome === 'ok' ? 'id-logo' : null);
        expect(form.pending).toBe(false);
        await upload;
      });

      it('does not keep the form pending once the row with the upload is removed', async () => {
        const { form, handler, pick, attachment } = uploadForm(timing, outcome);
        form.fields.club.fields.logo.value = 'id-old';

        const upload = pick(attachment, 'scan').catch(() => undefined);
        form.fields.attachments.remove(0);

        expect(form.pending).toBe(false);
        expect(attachment.pending).toBe(true);
        await form.fields.save.execute();
        expect(handler).toHaveBeenCalledWith(expect.objectContaining({ attachments: [] }), form);
        await upload;
        expect(attachment.pending).toBe(false);
      });
    },
  );
});

describe('the application loads, saves and rebinds', () => {
  describe.each(TIMINGS)('server answers %s', (timing) => {
    it.each(['ok', 'fail'] as const)(
      'submits once validation has settled, locks while saving, ends %s',
      async (outcome) => {
        const form = new Group({ name: new Field({ value: 'Ada', validators: [remoteCheck('macrotask')] }) });
        form.fields.name.value = 'Grace';
        const api = {
          save: (payload: unknown) =>
            answer(timing, () => {
              if (outcome === 'fail') throw new Error('offline');
              return payload as { name: string };
            }),
        };
        const lockedWhileSaving: boolean[] = [];

        async function submit() {
          await form.settled();
          if (!form.valid) return;
          form.access = 'readonly';
          try {
            lockedWhileSaving.push(!form.fields.name.effectiveEnabled);
            form.rebind(await api.save(form.value));
          } finally {
            form.access = 'editable';
          }
        }

        if (outcome === 'ok') await submit();
        else await expect(submit()).rejects.toThrow('offline');

        expect(lockedWhileSaving).toEqual([true]);
        expect(form.fields.name.value).toBe('Grace');
        expect(form.isChanged).toBe(outcome === 'fail');
        expect(form.fields.name.effectiveEnabled).toBe(true);
      },
    );

    it.each(['ok', 'fail'] as const)('renames optimistically, ending %s', async (outcome) => {
      const field = new Field({ value: 'Ada' });
      const api = {
        rename: () =>
          answer(timing, () => {
            if (outcome === 'fail') throw new Error('refused');
          }),
      };

      async function rename(name: string) {
        const previous = field.value;
        field.value = name;
        try {
          await api.rename();
        } catch (error) {
          if (field.value === name) field.value = previous;
          throw error;
        }
        if (field.value === name) field.rebind(name);
      }

      if (outcome === 'ok') await rename('Grace');
      else await expect(rename('Grace')).rejects.toThrow('refused');

      expect(field.value).toBe(outcome === 'ok' ? 'Grace' : 'Ada');
      expect(field.isChanged).toBe(false);
    });

    it.each(['text', 'image'])('shows the fields a loaded record of kind %s applies to', async (kind) => {
      const kindField = new Field({ value: '' });
      const isImage = new Statement(kindField, Operator.EQUALS, 'image');
      const form = new Group({
        kind: kindField,
        caption: new Field({ value: '', actions: [new ConditionalVisibilityAction(isImage)] }),
        src: new Field({ value: '', actions: [new ConditionalAccessAction(isImage)] }),
      });
      const api = { load: () => answer(timing, () => ({ kind, caption: 'c', src: 's' })) };

      form.rebind(await api.load());
      await nextTick();

      expect(form.fields.caption.visibility).toBe(kind === 'image' ? 'full' : 'suppress');
      expect(form.fields.src.access).toBe(kind === 'image' ? 'editable' : 'disabled');
      // visibility does not change what a field sends; access does
      expect(form.value).toEqual(kind === 'image' ? { kind, caption: 'c', src: 's' } : { kind, caption: 'c' });
      expect(form.isChanged).toBe(false);
    });
  });

  describe.each(TIMINGS.flatMap((first) => TIMINGS.map((second) => [first, second] as const)))(
    'lookup for the first postcode answers %s, for the second %s',
    (first, second) => {
      it('writes the city of the postcode entered last', async () => {
        const form = new Group({ postcode: new Field({ value: '' }), city: new Field({ value: '' }) });
        const cities: Record<string, string> = { '1000': 'Ljubljana', '4260': 'Bled' };
        const timings: Record<string, Timing> = { '1000': first, '4260': second };
        const api = { city: (postcode: string) => answer(timings[postcode], () => cities[postcode]) };
        const stop = watch(
          () => form.fields.postcode.value,
          async (postcode, _, onCleanup) => {
            let current = true;
            onCleanup(() => {
              current = false;
            });
            const city = postcode ? await api.city(postcode) : '';
            if (current) form.fields.city.value = city;
          },
        );

        form.fields.postcode.value = '1000';
        await nextTick();
        form.fields.postcode.value = '4260';
        await nextTick();
        await sleep(LATER_THAN_ANIMATIONS_MS + 50);
        stop();

        expect(form.fields.city.value).toBe('Bled');
      });
    },
  );
});

describe('a debounced availability check', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  describe.each(TIMINGS)('fetch answers %s', (timing) => {
    it.each(['free', 'taken', 'down'])('shows the verdict on a name that is %s', async (state) => {
      const requested: string[] = [];
      const fetch = (url: string, init: { signal: AbortSignal }) =>
        answer(timing, () => {
          init.signal.throwIfAborted();
          const name = new URL(url, 'http://localhost').searchParams.get('name')!;
          requested.push(name);
          if (state === 'down') throw new Error('offline');
          return { json: () => answer(timing, () => ({ free: state === 'free' })) };
        });

      function delay(ms: number, signal: AbortSignal) {
        return new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }

      const available = new Validators.Validator<string>(async (name, _oldName, _field, signal) => {
        if (Validators.isEmptyValue(name)) return null;
        await delay(300, signal);
        const response = await fetch(`/api/available?${new URLSearchParams({ name })}`, { signal });
        return (await response.json()).free ? null : [new ValidationError('app.taken', {}, 'This name is taken')];
      });
      const username = new Field({ value: '', validators: [available] });

      username.value = 'a';
      await vi.advanceTimersByTimeAsync(100);
      username.value = 'ada';
      expect(username.validating).toBe(true);
      await vi.advanceTimersByTimeAsync(300 + 2 * LATER_THAN_ANIMATIONS_MS);
      await username.settled();

      expect(requested).toEqual(['ada']);
      expect(codes(username)).toEqual({ free: [], taken: ['app.taken'], down: ['vue-forms.validation_failed'] }[state]);
      expect(username.validating).toBe(false);
    });
  });
});

import { type BenchRunOptions, test } from 'vitest';

import { ValueChangedAction } from '../src/actions/value-changed-action';
import type { Group } from '../src/group';
import { List } from '../src/list';

import {
  createItemTemplate,
  createList,
  createRows,
  FixtureVariant,
  ROW_COUNT,
  RowValue,
  TARGET_FIELD,
  TARGET_ROW,
  variants,
} from './fixtures';

/*
 * Scenario ids: S1a bulk build, S1b push build, S2a single-field write, S2b single-field write with a
 * ValueChangedAction on the list, S3 remove, S4a and S4b whole-list assignment, S4c whole-list assignment with a
 * ValueChangedAction on f0 that writes f7 of the same row, S6 the validity read, S7 the access toggle between editable
 * and readonly. Every scenario runs over both fixture variants.
 *
 * Sample counts are set per scenario instead of by elapsed time, because one sample of S1b costs seconds. A
 * benchmark function is called once when it is registered, to detect whether it is asynchronous, without a sample
 * being recorded, and warmup samples are discarded, so a scenario that has to build its own 1000-row list builds it
 * outside the recorded samples.
 */

const BUILD = { time: 0, iterations: 10, warmupTime: 0, warmupIterations: 2 };
const PUSH = { time: 0, iterations: 3, warmupTime: 0, warmupIterations: 0 };
const WRITE = { time: 0, iterations: 100, warmupTime: 0, warmupIterations: 20 };
const REMOVE = { time: 0, iterations: 20, warmupTime: 0, warmupIterations: 0 };
const ASSIGN = { time: 0, iterations: 10, warmupTime: 0, warmupIterations: 1 };
const READ = { time: 0, iterations: 100, warmupTime: 0, warmupIterations: 20 };

/**
 * Holds the fixture of the scenario currently running and drops the one before it, so a benchmark file that
 * covers nine scenarios over two variants keeps one 1000-row list alive rather than eighteen.
 */
let current: { key: string; list: List } | null = null;

function fixtureList(
  key: string,
  variant: FixtureVariant,
  setup?: (list: List) => void,
  build: (variant: FixtureVariant) => List = (v) => createList(v, ROW_COUNT),
): List {
  if (current?.key !== key) {
    current = { key, list: build(variant) };
    setup?.(current.list);
  }
  return current.list;
}

/** the rows every scenario assigns from; built once, because the scenarios measure the list, not the data */
const rows: Record<string, RowValue[]> = {
  same: createRows(ROW_COUNT),
  other: createRows(ROW_COUNT, 'b'),
  longer: createRows(ROW_COUNT + 1),
};

/** the fixture list whose f0 carries a second ValueChangedAction that writes f7 of the same row */
function createSiblingWritingList(variant: FixtureVariant): List {
  const template = createItemTemplate(variant);
  template.fields.f0.registerAction(
    new ValueChangedAction((field, supr, newValue, oldValue) => {
      (field.parent as Group).fields.f7.value = `computed-${newValue}`;
      supr(field, newValue, oldValue);
    }),
  );
  return new List(template, { value: rows.same });
}

/** counter behind every write, so no assignment is a no-op the value setter can return from */
let writes = 0;

/**
 * Declares a scenario as one test that benchmarks each fixture variant on its own, one after the other, so the
 * variants do not interleave and only one fixture list is alive at a time. The test has no timeout: one scenario
 * runs for longer than the default test timeout.
 */
function scenario(title: string, options: BenchRunOptions, run: (variant: FixtureVariant) => void) {
  test(title, { timeout: 0 }, async ({ bench }) => {
    for (const variant of variants) await bench(variant, () => run(variant)).run(options);
  });
}

/** consumes what a scenario produces, so no measured call can be dropped as dead code */
const sink: unknown[] = [];
const consume = (value: unknown) => {
  sink[0] = value;
};

scenario('S1a build a 1000-row list via new List(tpl, { value: rows })', BUILD, (variant) => {
  consume(new List(createItemTemplate(variant), { value: rows.same }));
});

scenario('S1b build a 1000-row list via 1000 push() calls', PUSH, (variant) => {
  const list = new List(createItemTemplate(variant));
  for (let i = 0; i < ROW_COUNT; i++) list.push(rows.same[i]);
  consume(list);
});

scenario('S2a write one field in row 500 of a 1000-row list, nothing mounted', WRITE, (variant) => {
  const row = fixtureList(`S2a-${variant}`, variant).get(TARGET_ROW)!;
  writes += 1;
  row.fields[TARGET_FIELD].value = `w-${writes}`;
});

scenario(
  'S2b write one field in row 500 of a 1000-row list with a ValueChangedAction on the list',
  WRITE,
  (variant) => {
    const list = fixtureList(`S2b-${variant}`, variant, (built) => {
      built.registerAction(new ValueChangedAction(() => undefined));
    });
    writes += 1;
    list.get(TARGET_ROW)!.fields[TARGET_FIELD].value = `w-${writes}`;
  },
);

// the list is one row shorter after every sample, so the scenario reports the average over a list shrinking
// from ROW_COUNT to ROW_COUNT minus the sample count
scenario('S3 list.remove(500) on a 1000-row list', REMOVE, (variant) => {
  consume(fixtureList(`S3-${variant}`, variant).remove(TARGET_ROW));
});

scenario('S4a list.value = rows, same length', ASSIGN, (variant) => {
  fixtureList(`S4a-${variant}`, variant).value = rows.same;
});

// the two arrays alternate, so every assignment lands on a list whose length differs from the one assigned
scenario('S4b list.value = rows, different length', ASSIGN, (variant) => {
  const list = fixtureList(`S4b-${variant}`, variant);
  writes += 1;
  list.value = writes % 2 === 0 ? rows.same : rows.longer;
});

// the two arrays alternate, so f0 changes in every row and its action runs once per row
scenario(
  'S4c list.value = rows, same length, with a ValueChangedAction on f0 that writes f7 of the row',
  ASSIGN,
  (variant) => {
    const list = fixtureList(`S4c-${variant}`, variant, undefined, createSiblingWritingList);
    writes += 1;
    list.value = writes % 2 === 0 ? rows.same : rows.other;
  },
);

scenario('S6 read list.valid on a 1000-row list', READ, (variant) => {
  consume(fixtureList(`S6-${variant}`, variant).valid);
});

scenario('S6 write one field in row 500, then read list.valid', WRITE, (variant) => {
  const list = fixtureList(`S6w-${variant}`, variant);
  writes += 1;
  list.get(TARGET_ROW)!.fields[TARGET_FIELD].value = `w-${writes}`;
  consume(list.valid);
});

scenario('S7 list.access = readonly, then back to editable, on a 1000-row list', WRITE, (variant) => {
  const list = fixtureList(`S7-${variant}`, variant);
  list.access = 'readonly';
  list.access = 'editable';
});

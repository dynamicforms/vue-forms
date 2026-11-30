/** The operators of a `Statement`: logic operators combine statements, comparators compare operands. */
export enum Operator {
  // Logic Operators
  NOT = 0,
  OR = 1,
  AND = 2,
  XOR = 3,
  NAND = 4,
  NOR = 5,

  // Comparators (comparison operators)
  EQUALS = -1,
  NOT_EQUALS = -2,
  GT = -3,
  LT = -4,
  GE = -5,
  LE = -6,
  IN = -7,
  NOT_IN = -8,
  INCLUDES = -9,
  NOT_INCLUDES = -10,
}

// exported, as the enum is: vite-plugin-dts appends a local `declare namespace` to every declaration bundle, where it
// conflicts with the exported enum
// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace Operator {
  export function fromString(operator: string): Operator {
    const op = operator.toLowerCase();
    if (op === 'not') return Operator.NOT;
    if (op === 'or') return Operator.OR;
    if (op === 'and') return Operator.AND;
    if (op === 'xor') return Operator.XOR;
    if (op === 'nand') return Operator.NAND;
    if (op === 'nor') return Operator.NOR;

    if (op === 'equals') return Operator.EQUALS;
    if (['not_equals', 'not-equals', 'not equals'].includes(op)) return Operator.NOT_EQUALS;
    if (op === 'gt') return Operator.GT;
    if (op === 'lt') return Operator.LT;
    if (op === 'ge') return Operator.GE;
    if (op === 'le') return Operator.LE;
    if (op === 'in') return Operator.IN;
    if (['not_in', 'not-in', 'not in'].includes(op)) return Operator.NOT_IN;
    if (op === 'includes') return Operator.INCLUDES;
    if (['not_includes', 'not-includes', 'not includes'].includes(op)) return Operator.NOT_INCLUDES;
    throw new Error(`Unrecognised operator ${op}`);
  }

  /** `mode` as an operator: a number that is an operator value, or a name `fromString()` parses; else throws. */
  export function fromAny(mode: any): Operator {
    const input = typeof mode === 'number' ? mode : Operator.fromString(mode as string);
    if (Object.values(Operator).includes(input)) return input;
    throw new Error(`Unrecognised operator ${mode}`);
  }

  /** Whether `operator` is an operator or the name of one; an unknown name is not, and does not throw. */
  export function isDefined(operator: number | string): boolean {
    if (typeof operator === 'number') return Object.values(Operator).includes(operator);
    try {
      return Object.values(Operator).includes(Operator.fromString(operator));
    } catch {
      return false;
    }
  }

  /** Whether `operator` is a logic operator (`NOT` … `NOR`) rather than a comparison. */
  export function isLogicOperator(operator: Operator): boolean {
    return operator >= 0;
  }
}

Object.freeze(Operator);

export default Operator;

# view()

`view(element)` returns a form element as its data: the members of a group and the rows of a list are plain
properties, and the element itself is `$`. Every read and every write through the view goes to the element, so
code may use the view and the element interchangeably, and a project may keep only the view of what it builds.
The view of a field or an action has only `$`, and writing any key to it, `$` included, throws a `TypeError`.

```typescript
import { Field, Group, List, view } from '@dynamicforms/vue-forms';

const cart = view(new Group({
  items: new List(new Group({ name: new Field({ value: '' }), quantity: new Field({ value: 1 }) })),
  coupon: new Field<string | null>({ value: null }),
}));

cart.coupon = 'SPRING';                         // writes the field
cart.items!.push({ name: 'Mug', quantity: 2 }); // a list's view is an array
cart.items![0]!.quantity;                        // 2
cart.$.valid;                                    // the group
cart.$.value;                                    // what the group sends
```

## The rule

| Key | What it reaches |
| --- | --- |
| a member name of a group, an index of a list | the member or the row: a field as its **value**, a container as its **view** |
| `$` | the element itself |

Every member is present with what it holds, whatever its access or visibility, so a disabled field reads and writes
like any other, and `Object.keys()`, spreading and `JSON.stringify()` see the same keys. This is the rule `fullValue`
follows ([What a container serialises](/api/container#what-a-container-serializes)).

Writing a member's key writes the field's value. A container is replaced through its element
(`cart.$.fields.delivery.value = { … }` or `cart.delivery!.$.value = { … }`), which accepts what the container's
setter accepts, `null` included. Writing a key that is not a member throws a `TypeError`, and so does deleting a key.
`cart.$.addField()` and `cart.$.removeField()` change the set of members. Assigning `$` throws a `TypeError`.

## Lists

The view of a list is an array: `Array.isArray()` is `true`, and `map`, `filter`, `find`, `includes`, `for…of` and
the other reading methods read it through its length and its indices. The mutations are carried out as the list's own
operations, so every row keeps its element, its errors and its `touched`, and `ListItemAddedAction` and
`ListItemRemovedAction` fire for each row that enters or leaves:

| Array method | Carried out as |
| --- | --- |
| `push(...)` | `list.push()` for each item |
| writing an index past the end | `list.insert()` at that index; each row in the gap is built from the item template, or is an empty element of the written item's type where the list has no item template |
| `pop()`, `shift()`, setting `length` lower | `list.remove()` of the rows that go |
| `unshift(...)`, `splice(...)` | `list.remove()` and `list.insert()` at the positions |
| `sort()`, `reverse()` | the rows put in the new order in place: the set of rows does not change, so no `ListItemAddedAction` or `ListItemRemovedAction` fires; `ValueChangedAction` does |
| writing an index | the row's value |

`fill()` and `copyWithin()` throw a `TypeError`, and so does setting `length` higher. Setting `length` to a value an
array refuses (negative, a fraction, `NaN`) throws a `RangeError`, as on an array. `splice()` reads its arguments as
`Array.prototype.splice` does: with none it removes nothing, with `start` alone it removes to the end, and an explicit
`undefined` count removes nothing. An item may be the data a row
is built from, an element, or the view of one. Every row the list holds has an index in the view, whatever its
access.

## One view per element

`view(element) === view(element)`, and `view()` of a view returns that view. A container's member reads as the view
of that member, so `view(form).address === view(form.fields.address)`.

## Vue

Every read goes through the tracked state of the element behind it, so an effect re-runs only for what it read:
`watch(() => cart.coupon, …)` runs when the coupon changes, not when a quantity does.
`v-model="cart.coupon"` reads and writes the field. `reactive()` returns a view unchanged, as it does an element.

## Types

`View<E>` types a field member by its value and a container member by its view; no member is optional.
A container's key is read-only. A list's view is typed as an array without `fill` and `copyWithin`, with `push`,
`unshift` and `splice` typed to take row data, an element or a view. `$` is typed as the element.

## Names a view cannot hold

A group with a member named `$` or `then`, or with a name that starts with `__v_`, cannot be viewed: `view()` throws
a `TypeError`. `$` is the element, a `then` member would make `await` treat the view as a promise, and `__v_` names
are reserved by Vue. Once a group has a view, `addField()` with such a name throws the same `TypeError`.

## What stays with elements

The handlers an element runs (actions, validators, `ConditionalStatementAction` executors) receive the element,
not a view. Wrap it where the handler reads data: `view(field.parent!)`.

See also [Application state](/guide/cookbook#application-state) in the cookbook, which keeps a whole shopping cart in
one view.

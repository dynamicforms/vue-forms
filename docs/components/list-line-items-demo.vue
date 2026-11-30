<template>
  <div>
    <v-card class="mb-4">
      <v-card-title>Invoice Line Items</v-card-title>
      <v-card-text>
        <v-form @submit.prevent>
          <v-row v-for="(row, index) in rows" :key="index" class="align-start" density="compact">
            <v-col cols="12" sm="5">
              <v-text-field
                v-model="row.fields.description.value"
                label="Description"
                :error-messages="getErrorMessages(row.fields.description)"
                hide-details="auto"
              ></v-text-field>
            </v-col>

            <v-col cols="5" sm="2">
              <v-text-field
                v-model.number="row.fields.quantity.value"
                type="number"
                label="Quantity"
                :error-messages="getErrorMessages(row.fields.quantity)"
                hide-details="auto"
              ></v-text-field>
            </v-col>

            <v-col cols="7" sm="3">
              <v-text-field
                v-model.number="row.fields.unitPrice.value"
                type="number"
                label="Unit Price"
                :error-messages="getErrorMessages(row.fields.unitPrice)"
                hide-details="auto"
              ></v-text-field>
            </v-col>

            <v-col cols="12" sm="2" class="d-flex align-center">
              <v-btn
                icon="mdi-table-row-plus-before"
                variant="text"
                title="Insert a line above"
                aria-label="Insert a line above"
                @click="insertAbove(index)"
              ></v-btn>
              <v-btn
                icon="mdi-delete-outline"
                variant="text"
                title="Remove this line"
                aria-label="Remove this line"
                @click="lineItems.remove(index)"
              ></v-btn>
            </v-col>
          </v-row>
        </v-form>

        <p v-if="rows.length === 0">The invoice has no line items.</p>
      </v-card-text>

      <v-card-actions>
        <v-btn color="primary" prepend-icon="mdi-plus" @click="addLine">Add Line</v-btn>
        <v-btn color="primary" class="ml-2" :disabled="!lineItems.valid" @click="submit">Submit</v-btn>
      </v-card-actions>
    </v-card>

    <v-card>
      <v-card-title>List Output</v-card-title>
      <v-card-text>
        <p>List is {{ lineItems.valid ? 'valid' : 'invalid' }}</p>
        <pre class="output">{{ JSON.stringify(lineItems.value, null, 2) }}</pre>
        <p class="mt-4">List events</p>
        <pre class="output">{{ events.length ? events.join('\n') : 'Add, insert or remove a line to see events' }}</pre>
      </v-card-text>
    </v-card>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  type FieldBase,
  Group,
  Field,
  List,
  ListItemAddedAction,
  ListItemRemovedAction,
  ValueChangedAction,
  ValidationError,
  Validators,
} from '../../src'; // from '@dynamicforms/vue-forms'

// The item template: the declaration of a single row, bound to the data of every row the list holds.
// The Required validator is declared once here and applies to the description of every row.
const lineItem = new Group({
  description: new Field({ value: '', validators: [new Validators.Required()] }),
  quantity: new Field({ value: 1 }),
  unitPrice: new Field<number | null>({ value: null })
});

// A validator on a field of the item template runs in every row. Inside a row, field.parent is that row's Group, so
// the lookup below reads the quantity of the same row. A row is built member by member, so the first run happens
// before the member has a row: the validator has no result, and markRecordIncomplete() makes the row run it again
// once the row exists.
lineItem.fields.unitPrice.registerAction(new Validators.Validator((newValue, oldValue, field) => {
  const row = field.parent;
  if (!(row instanceof Group)) {
    field.markRecordIncomplete();
    return null;
  }
  if (row.fields.quantity.value > 0 && (newValue === null || newValue === '')) {
    return [new ValidationError('app.unit_price_required', {}, 'Unit price is required when quantity is above zero')];
  }
  return null;
}));

// The rule spans two fields, so a new quantity re-validates the unit price of the same row
lineItem.fields.quantity.registerAction(new ValueChangedAction((field, supr, newValue, oldValue) => {
  const result = supr(field, newValue, oldValue);
  if (field.parent instanceof Group) field.parent.fields.unitPrice.validate(true);
  return result;
}));

// The last few list events, newest last
const events = ref<string[]>([]);

function logEvent(message: string) {
  events.value = [...events.value, message].slice(-6);
}

// The list, built from the item template and populated with two rows
const lineItems = new List(lineItem, {
  value: [
    { description: 'Consulting hours', quantity: 8, unitPrice: 120 },
    { description: 'Travel expenses', quantity: 1, unitPrice: 85 }
  ],
  actions: [
    new ListItemAddedAction((field, supr, item, index) => {
      logEvent(`item added at index ${index}`);
      return supr(field, item, index);
    }),
    new ListItemRemovedAction((field, supr, item, index) => {
      logEvent(`item removed at index ${index}`);
      return supr(field, item, index);
    })
  ]
});

// list.items returns the Group of every row; the inputs bind to these. The array is frozen and is rebuilt when
// rows are added or removed, and the read is reactive, so this recomputes on every mutation.
const rows = computed(() => lineItems.items);

function addLine() {
  lineItems.push({ description: '', quantity: 1, unitPrice: null });
}

function insertAbove(index: number) {
  lineItems.insert({ description: '', quantity: 1, unitPrice: null }, index);
}

// Submit reports, in the event log, how many line items the list sends
function submit() {
  logEvent(`submitted ${lineItems.value.length} line items`);
}

// Vuetify's error-messages prop takes strings; the demo shows each error's English detail
function getErrorMessages(field: FieldBase) {
  return field.errors.map((error) => error.detail);
}
</script>

<style scoped>
.output {
  background-color: #f5f5f5;
  padding: 1rem;
  border-radius: 4px;
  white-space: pre-wrap;
}
</style>

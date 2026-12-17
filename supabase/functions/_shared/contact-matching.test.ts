import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { claimUnlinkedCustomer, findContactByEmail } from "./contact-matching.ts";

type Row = Record<string, unknown>;

/** In-memory tables with PostgREST's ILIKE rules: `*` and `%` match any run, `_` one character. */
function database(tables: Record<string, Row[]>, failure?: string) {
  return {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let changes: Row | null = null;
      const query = {
        select: () => query,
        update(values: Row) { changes = values; return query; },
        ilike(column: string, pattern: string) {
          const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*").replace(/_/g, ".");
          filters.push(row => new RegExp(`^${source}$`, "is").test(String(row[column])));
          return query;
        },
        eq(column: string, value: unknown) { filters.push(row => row[column] === value); return query; },
        is(column: string, value: unknown) { filters.push(row => row[column] === value); return query; },
        then(resolve: (result: unknown) => void) {
          if (failure) return resolve({ data: null, error: { message: failure } });
          const rows = tables[table].filter(row => filters.every(filter => filter(row)));
          if (changes) for (const row of rows) Object.assign(row, changes);
          resolve({ data: rows.map(row => ({ ...row })), error: null });
        },
      };
      return query;
    },
    // deno-lint-ignore no-explicit-any
  } as any;
}

const contacts = () => [
  { id: "jan", email: "Jan@example.com ", converted_to_customer_id: "customer-jan" },
  { id: "underscore", email: "a_b@example.com", converted_to_customer_id: null },
];

Deno.test("a contact is found by its own address, ignoring case and outer spaces", async () => {
  const db = database({ contacts: contacts() });
  assertEquals(await findContactByEmail(db, " JAN@example.com"), { id: "jan", converted_to_customer_id: "customer-jan" });
  assertEquals((await findContactByEmail(db, "a_b@example.com"))?.id, "underscore");
});

Deno.test("wildcard characters in an address never match someone else's contact", async () => {
  const db = database({ contacts: contacts() });
  for (const email of ["j_n@example.com", "j%@example.com", "j*@example.com", "%", "_", "an@example.com", "", " "]) {
    assertEquals(await findContactByEmail(db, email), null, email);
  }
  const both = database({ contacts: [...contacts(), { id: "axb", email: "axb@example.com", converted_to_customer_id: null }] });
  assertEquals((await findContactByEmail(both, "a_b@example.com"))?.id, "underscore");
});

Deno.test("only a customer without a login can be claimed", async () => {
  const customers = [{ id: "free", user_id: null }, { id: "owned", user_id: "owner" }];
  const db = database({ customers });
  assertEquals(await claimUnlinkedCustomer(db, "free", "new-user"), true);
  assertEquals(await claimUnlinkedCustomer(db, "owned", "new-user"), false);
  assertEquals(await claimUnlinkedCustomer(db, "free", "second-user"), false);
  assertEquals(customers.map(row => row.user_id), ["new-user", "owner"]);
});

Deno.test("a database error is reported, not treated as no match", async () => {
  const db = database({ contacts: [], customers: [] }, "unavailable");
  await assertRejects(() => findContactByEmail(db, "jan@example.com"), Error, "unavailable");
  await assertRejects(() => claimUnlinkedCustomer(db, "free", "user"), Error, "unavailable");
});

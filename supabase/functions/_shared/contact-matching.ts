import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";

export interface MatchedContact { id: string; converted_to_customer_id: string | null }

const normalize = (email: string) => email.trim().toLowerCase();

/**
 * The contact with exactly this address, ignoring case and outer spaces, as the
 * unique index on contacts does. `_`, `%` and `*` are valid in an address but are
 * wildcards in ILIKE, so the query only narrows the rows; equality decides.
 */
export async function findContactByEmail(
  client: Pick<SupabaseClient, "from">,
  email: string,
): Promise<MatchedContact | null> {
  const wanted = normalize(email);
  if (!wanted) return null;
  const { data, error } = await client.from("contacts")
    .select("id, email, converted_to_customer_id")
    .ilike("email", `%${wanted}%`);
  if (error) throw new Error(`Contact lookup failed: ${error.message}`);
  const match = (data ?? []).find(row => typeof row.email === "string" && normalize(row.email) === wanted);
  return match ? { id: match.id, converted_to_customer_id: match.converted_to_customer_id } : null;
}

/** Give a customer without a login to this user. False when it already has one. */
export async function claimUnlinkedCustomer(
  client: Pick<SupabaseClient, "from">,
  customerId: string,
  userId: string,
): Promise<boolean> {
  const { data, error } = await client.from("customers")
    .update({ user_id: userId })
    .eq("id", customerId)
    .is("user_id", null)
    .select("id");
  if (error) throw new Error(`Customer link failed: ${error.message}`);
  return (data ?? []).length === 1;
}

-- Row-level security lets customers update their own customers row, but it cannot
-- limit which columns they change, so a customer could grant themselves a
-- subscription or repoint their Stripe, contact or login link.
--
-- Customers may change only the fields that the portal edits for them. Every other
-- column, including any added later, is protected by default. Staff, the service
-- role and SECURITY DEFINER functions are unaffected. Column grants cannot do this:
-- staff share the authenticated role.
--
-- Safe to run more than once.
CREATE OR REPLACE FUNCTION private.protect_customer_owned_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER -- current_user must stay the caller's role
SET search_path = ''
AS $$
DECLARE
  editable constant text[] := ARRAY[
    'site_street', 'site_postcode', 'site_city',
    'billing_street', 'billing_postcode', 'billing_city', 'billing_same_as_site',
    'marketing_opt_out', 'marketing_opt_out_at',
    'primary_home_id'
  ];
BEGIN
  IF current_user IN ('anon', 'authenticated')
    AND (to_jsonb(NEW) - editable) IS DISTINCT FROM (to_jsonb(OLD) - editable)
    AND NOT coalesce(public.is_staff(auth.uid()), false)
  THEN
    RAISE EXCEPTION 'Customers cannot change protected account fields'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.protect_customer_owned_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS protect_customer_owned_columns ON public.customers;
CREATE TRIGGER protect_customer_owned_columns
BEFORE UPDATE ON public.customers
FOR EACH ROW EXECUTE FUNCTION private.protect_customer_owned_columns();

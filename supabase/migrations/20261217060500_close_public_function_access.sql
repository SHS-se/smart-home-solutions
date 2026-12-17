-- SECURITY DEFINER functions in the public schema bypass row-level security, and
-- Supabase's default grants let anyone call a new one over the API without
-- signing in. Anonymous callers could finalize a draft invoice, use up invoice
-- and quote numbers, and write price history.
--
-- Functions left callable without signing in on purpose: is_staff, is_admin,
-- get_customer_id_for_user and the can_access_* helpers, which row-level security
-- policies evaluate as the caller, and get_public_business_settings, which the
-- public pages read.
--
-- service_role keeps access to everything. Safe to run more than once.

-- 1. Internal: called only by triggers, by other SECURITY DEFINER functions or by
-- edge functions using the service role.
REVOKE EXECUTE ON FUNCTION
  public.finalize_local_invoice(uuid, text, uuid),
  public.allocate_invoice_number(),
  public.allocate_acc_verification_number(),
  public.allocate_acc_verification_number(date),
  public.generate_next_quote_number(),
  public.set_app_environment(text),
  public.sku_compute_pricing(numeric, boolean, numeric, uuid, numeric, integer),
  public.sku_insert_price_history(uuid, text, numeric, boolean, numeric, numeric, uuid, numeric, integer, numeric, integer, numeric, integer, numeric, numeric),
  public.claim_energy_weather_sync(text),
  -- Trigger functions: PostgreSQL does not check EXECUTE when a trigger fires.
  public.acc_assert_purchase_exchange_override_allowed(),
  public.auto_assign_quote_number(),
  public.energy_comfort_target_recommendation(),
  public.energy_configuration_change_recommendation(),
  public.energy_value_change_recommendation(),
  public.freeze_customer_snapshot_on_issue(),
  public.margin_rules_update_trigger(),
  public.notify_energy_replan(),
  public.prevent_duplicate_supplier_invoice_insert(),
  public.sku_pricing_after_trigger(),
  public.sku_pricing_before_trigger(),
  public.validate_assignment_customer_match()
FROM PUBLIC, anon, authenticated;

-- 2. Portal functions: signed-in users only. Each keeps its own access check.
REVOKE EXECUTE ON FUNCTION
  public.acc_ensure_current_periods(),
  public.acc_ensure_current_vat_periods(),
  public.clear_energy_billing_file_paths(uuid, uuid[]),
  public.create_energy_billing_document(uuid, jsonb, jsonb),
  public.delete_energy_billing_document(uuid, uuid),
  public.delete_energy_parse_failure(uuid, uuid),
  public.delete_energy_usage_import(uuid, uuid),
  public.energy_home_matches_customer(uuid, uuid),
  public.import_energy_usage_readings(uuid, text, text, text, jsonb),
  public.is_staff_table_empty(),
  public.publish_energy_supplier_version(uuid, text, date, jsonb, text),
  public.publish_energy_tariff_version(uuid, text, date, text, jsonb, text),
  public.record_energy_parse_failure(uuid, jsonb),
  public.record_home_fuse_change(uuid, date, integer),
  public.revoke_ha_device_token(uuid),
  public.set_energy_tariff_settings(uuid, text, boolean, boolean, boolean)
FROM PUBLIC, anon;

-- 3. New functions: no access without signing in unless a migration grants it.
-- PUBLIC's built-in access can only be removed for every schema at once. Table
-- constraints and defaults run functions as the writing role, so keep new private
-- functions executable by the roles that write; neither can reach that schema
-- directly.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA private GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;

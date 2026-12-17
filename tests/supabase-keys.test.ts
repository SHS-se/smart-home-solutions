import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { secretApiKey } from "../scripts/supabase-keys.ts";

const legacy = [
  { name: "anon", api_key: "legacy.anon.jwt" },
  { name: "service_role", api_key: "legacy.service.jwt" },
];
const publishable = { name: "default", api_key: "sb_publishable_example" };

Deno.test("deployment scripts use the default secret key, never a legacy or publishable one", () => {
  assertEquals(secretApiKey([
    ...legacy, publishable,
    { name: "other", api_key: "sb_secret_other" },
    { name: "default", api_key: "sb_secret_default-1_A" },
  ]), "sb_secret_default-1_A");
});

Deno.test("a secret key under another name is used when there is no default", () => {
  assertEquals(secretApiKey([...legacy, { name: "ci", api_key: "sb_secret_ci" }]), "sb_secret_ci");
});

Deno.test("masked, missing and malformed keys are refused", () => {
  assertEquals(secretApiKey([...legacy, publishable]), undefined);
  assertEquals(secretApiKey([{ name: "default", api_key: "sb_secret_abc12······" }]), undefined);
  assertEquals(secretApiKey([null, { name: "default", api_key: null }]), undefined);
  assertEquals(secretApiKey({ message: "unauthorized" }), undefined);
});

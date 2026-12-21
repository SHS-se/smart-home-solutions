import { assert, assertEquals } from "jsr:@std/assert@1";

const root = new URL("../", import.meta.url);

function retiredNames(): string[] {
  return Deno.readTextFileSync(new URL("supabase/retired-functions.txt", root))
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

Deno.test("retired edge functions stay out of supabase/functions", () => {
  const names = retiredNames();
  assert(names.length > 0);
  const present = names.filter((name) => {
    try {
      return Deno.statSync(new URL(`supabase/functions/${name}`, root)).isDirectory;
    } catch {
      return false;
    }
  });
  assertEquals(present, []);
});

Deno.test("retired edge function names are plain function slugs", () => {
  for (const name of retiredNames()) assert(/^[a-z0-9][a-z0-9_-]*$/.test(name), name);
});

Deno.test("no deployed code calls a retired edge function", () => {
  const names = retiredNames();
  const roots = ["src", "supabase/functions"];
  const offenders: string[] = [];
  const walk = (dir: URL, rel: string) => {
    for (const entry of Deno.readDirSync(dir)) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory) walk(new URL(`${entry.name}/`, dir), path);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        const text = Deno.readTextFileSync(new URL(entry.name, dir));
        for (const name of names) if (text.includes(`functions/v1/${name}`) || text.includes(`invoke("${name}"`) || text.includes(`invoke('${name}'`)) offenders.push(`${path}: ${name}`);
      }
    }
  };
  for (const r of roots) walk(new URL(`${r}/`, root), r);
  assertEquals(offenders, []);
});

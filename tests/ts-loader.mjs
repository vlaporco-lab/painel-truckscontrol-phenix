import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (specifier.startsWith(".") && context.parentURL) {
      const base = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(base))) {
        return { url: base.href, shortCircuit: true };
      }
    }
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      return await nextResolve(specifier + ".js", context);
    }
    throw err;
  }
}
`)}`
);

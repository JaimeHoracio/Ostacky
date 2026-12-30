/**
 * Toma una foto de variables de entorno y devuelve la función que las restaura.
 * Un test que fija OSTACKY_* sin restaurar contamina a los archivos que corren después
 * en el mismo proceso de `bun test` (fuga real: tests/zz-leak-probe).
 */
export function snapshotEnv(keys: string[]): () => void {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

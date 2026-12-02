/** Read the first defined variable, preserving explicitly empty values. */
export function readEnv(name: `AGENTHUB_${string}`, env: NodeJS.ProcessEnv = process.env): { name: string; value: string | undefined } {
  const candidates = [name, name.replace(/^AGENTHUB_/, "WHEELHOUSE_"), name.replace(/^AGENTHUB_/, "AGENT_HUB_")];
  const used = candidates.find(candidate => env[candidate] !== undefined) ?? name;
  return { name: used, value: env[used] };
}
